import type { LeaderPolicy, ModelChoice } from '../../shared/index.js'
import type { FederatedTeamDetail } from '../ui.js'

export interface OrgRoleChoice {
  id: string
  name: string
  summary?: string
  revision: number | null
}

export interface InitialOrgSeat {
  seatId: string
  parentSeatId: string | null
  displayName: string
  roleId: string | null
  model?: ModelChoice
  brief?: string
}

export type OrgTreeEditorProps =
  | {
      mode: 'create'
      roles: OrgRoleChoice[]
      initialTitle?: string
      initialWorkspaceCwd?: string
      initialPreset?: string
      initialLeaderPolicy?: LeaderPolicy
      initialSeats?: InitialOrgSeat[]
      initialLeaderSeatId?: string
      onCreated: (detail: FederatedTeamDetail) => void
      onClose: () => void
    }
  | {
      mode: 'edit'
      runId: string
      roles: OrgRoleChoice[]
      onChanged: (detail: FederatedTeamDetail) => void
      onClose: () => void
    }
