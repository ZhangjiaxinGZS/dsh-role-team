import type { EventEmitter } from 'node:events'
import type { FederatedRun, FederatedSeat } from '../../shared/federation.js'
import type { ScopedBrief, TeamCharter } from '../../shared/federation-briefs.js'
import type { FederationTaskBoard } from '../../shared/federation-tasks.js'

export interface FederatedSeatGeneration {
  seatId: string
  generation: number
  sessionId: string
  roleId: string | null
  adoptedRoleRev: number
  createdAt: string
  archivedAt: string | null
}

export interface FederatedRunMeta {
  runId: string
  title: string
  workspaceCwd: string
  locale: 'zh' | 'en'
  status: 'active' | 'archived'
  createdAt: string
  updatedAt: string
  agentPreset?: string
}

export interface FederatedTeamSnapshot {
  run: FederatedRun
  meta: FederatedRunMeta
  seats: FederatedSeat[]
  generations: FederatedSeatGeneration[]
}

export type FederationChangeKind = 'topology' | 'brief' | 'tasks' | 'schedules'

export interface FederatedRuntimeView {
  readonly changes: EventEmitter<{ changed: [kind: FederationChangeKind, runId: string] }>
  hasRun(runId: string): boolean
  listTeams(): FederatedTeamSnapshot[]
  getTeam(runId: string): FederatedTeamSnapshot | undefined
  findTeamBySession(sessionId: string): { team: FederatedTeamSnapshot; seat: FederatedSeat } | undefined
  readTasks(runId: string): Promise<FederationTaskBoard>
  readCharter(runId: string): Promise<TeamCharter | null>
  saveTeamCharter(input: {
    runId: string
    text: string
    standingRules?: string
    expectedHash: string | null
  }): Promise<{ ok: boolean; charter?: TeamCharter | null; error?: string }>
  listBriefs(runId: string): Promise<ScopedBrief[]>
  saveScopedBrief(input: {
    runId: string
    ownerSeatId: string
    briefId?: string | null
    text: string
    standingRules?: string
    expectedHash: string | null
    expectedBindingRevision?: number | null
  }, expectedTopologyRevision?: number): Promise<{ ok: boolean; brief?: ScopedBrief; error?: string }>
  resetFederatedSeat(input: {
    runId: string
    seatId: string
    expectedTopologyRevision: number
    expectedGeneration: number
    handoff?: string
  }): Promise<{ generation: number; sessionId: string }>
  interruptTeam?(runId: string): Promise<{ interruptedSeatIds: string[]; interruptedCount: number }>
}
