// 2026-11-30 审计修复（P1-3-4）：文本「确认」必须与点「确认目标」卡等价——含任务边界副作用。
// 原实现：send 的 pending 文本分流只调 confirm(pendingKind)（领域状态 + 镜像），
// 但任务边界（goalSeq 递增 → clearTrust 清任务信任 + planned-files:reset）只在卡片按钮路径触发
// （MainWorkspace.handleGoalConfirmed）。结果：打字确认的换目标提议，旧任务的「已记住路径」
// 越过边界继续放行——信任不跨任务（docs/domain/02-domain-model.md:182）。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { sendChat, startFromScratch } from './scenarios'

test('文本「确认」换目标 = 任务边界：清空任务信任并对 main 计划清单发 reset', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    extraInit: `
      window.__nfResets = 0;
      (() => {
        const pf = bridge.plannedFiles;
        const orig = pf.reset;
        pf.reset = async () => { window.__nfResets++; return orig ? orig() : { files: [], approved: false }; };
      })();
    `,
  })
  await startFromScratch(page)
  await sendChat(page, '做个待办应用')
  await h.emit([chunk.tool('propose_goal', { statement: '做一个待办应用' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认目标' }).click()
  await expect(
    page.locator('.nf-msg--assistant .nf-msg__body').filter({ hasText: '搭档处理中' }),
  ).toBeVisible({ timeout: 5000 })
  await h.emit([
    chunk.tool('propose_plan', {
      summary: '单页方案',
      files: [{ path: '/test/first.ts', reason: '入口' }],
    }),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(
    page.locator('.nf-msg--assistant .nf-msg__body').filter({ hasText: '搭档处理中' }),
  ).toBeVisible({ timeout: 5000 })

  // 本任务内记住一个路径（信任条出现 = 任务级信任非空）——走批量授权卡（点「批准这批文件」）
  await h.emit([
    chunk.tool('approve-files', {
      summary: '本任务文件',
      files: [{ path: '/test/first.ts', reason: '入口' }],
    }),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '批准这批文件' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '批准这批文件' }).click()
  await expect(page.locator('.nf-trustbar')).toBeVisible({ timeout: 10000 })
  const resetsBefore = await page.evaluate(
    () => (window as unknown as { __nfResets: number }).__nfResets,
  )

  // 换目标重提议（goal 已确认——按 ADR-006 渲染，再确认 = 新任务边界）
  await h.emit([chunk.tool('propose_goal', { statement: '换成记账应用' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 10000 })

  // 用**文本**确认（不是点卡）——必须等同点卡：边界重置
  await sendChat(page, '确认')
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __nfResets: number }).__nfResets))
    .toBeGreaterThan(resetsBefore)
  // 任务信任条消失（clearTrust 已执行）
  await expect(page.locator('.nf-trustbar')).toHaveCount(0, { timeout: 10000 })
})
