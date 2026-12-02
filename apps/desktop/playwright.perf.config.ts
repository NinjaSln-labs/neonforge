import { defineConfig } from '@playwright/test'

// 渲染器 UI 性能基准专用配置：mock bridge、无视觉基线、单 worker。
export default defineConfig({
  testDir: './tests/perf',
  testMatch: /\.perf\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  webServer: {
    // 2026-12-02：直接执行 vite 的 bin，不套 `npx`——少一层 shell 包装，
    // Playwright 终止 webServer 时杀到的是真实进程，不依赖 shell 的进程组语义。
    // （曾误以为这能解释一次 160 s 的慢运行，实测证伪：当时是并发的遗留 vite 抢 CPU。
    //   DEBUG=pw:webserver 显示改动前后收尾都只要 ~9 ms。）
    command: './node_modules/.bin/vite --config vite.config.ts --port 5176 --strictPort',
    url: 'http://localhost:5176',
    reuseExistingServer: true,
    timeout: 90_000,
  },
  use: {
    baseURL: 'http://localhost:5176',
    browserName: 'chromium',
    headless: true,
    viewport: { width: 1280, height: 800 },
    trace: 'off',
  },
})
