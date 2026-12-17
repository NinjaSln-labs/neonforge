// ApprovalTicketStore 单例（main userData/workspace/approval-tickets.json；V2 / ADR-033）。
import { app } from 'electron'
import path from 'node:path'
import { ApprovalTicketStore } from './approvalTicketStore.js'

let store: ApprovalTicketStore | null = null

export function getApprovalTicketStore(): ApprovalTicketStore {
  if (!store) {
    store = new ApprovalTicketStore(
      path.join(app.getPath('userData'), 'workspace', 'approval-tickets.json'),
    )
  }
  return store
}
