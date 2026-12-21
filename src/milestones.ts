import type { Milestone } from './schema'

/**
 * Append-only persistence contract for document milestones. There is no update
 * or delete operation: milestones are recorded once and remain part of the
 * document's history.
 */
export interface MilestoneStore {
  listMilestones(documentId: string): Promise<readonly Milestone[]>
  addMilestone(milestone: Milestone): Promise<Milestone>
}

function cloneMilestone(milestone: Milestone): Milestone {
  return structuredClone(milestone)
}

/**
 * In-memory append-only milestone store. Stored and returned values are
 * defensive copies, and listings preserve insertion order.
 */
export function createInMemoryMilestoneStore(): MilestoneStore {
  const byDocument = new Map<string, Milestone[]>()

  return {
    async listMilestones(documentId) {
      const stored = byDocument.get(documentId) ?? []
      return stored.map(cloneMilestone)
    },

    async addMilestone(milestone) {
      const copy = cloneMilestone(milestone)
      const existing = byDocument.get(milestone.documentId)
      if (existing) existing.push(copy)
      else byDocument.set(milestone.documentId, [copy])
      return cloneMilestone(copy)
    },
  }
}
