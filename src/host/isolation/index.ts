import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-fs'
import { realpath, stat } from 'node:fs/promises'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

export const trainingTools = ['update_role', 'remember_experience', 'revise_experience', 'delete_experience'] as const

function inside(base: string, target: string) {
  const tail = relative(base, target)
  return tail !== '..' && !tail.startsWith('..' + sep) && !isAbsolute(tail)
}

export async function workspacePath(path: string, roles: string) {
  if (!isAbsolute(path)) throw new Error('Select an absolute workspace directory')
  const cwd = await realpath(path)
  if ([roles, join(dirname(roles), 'teams'), join(dirname(roles), 'federation')].some(root => inside(root, cwd) || inside(cwd, root)) || !(await stat(cwd)).isDirectory())
    throw new Error('Workspace must be a directory separate from the role library')
  return cwd
}

// Session discovery and direct Session messages cross the managed team tree.
const crossSession = new Set([
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
  'session_reference',
  'session_send_message',
  'list_workspace',
  'list_session',
])
function blockedTool(name: string) {
  return crossSession.has(name.replaceAll('-', '_'))
}

function fileTargets(name: string, args: Record<string, unknown>): string[] {
  switch (name) {
    case 'read':
    case 'read_image':
    case 'write':
    case 'edit':
      return typeof args.file_path === 'string' ? [args.file_path] : []
    case 'glob':
    case 'grep':
    case 'str_replace_editor':
      return [typeof args.path === 'string' ? args.path : '.']
    case 'apply_patch':
      if (typeof args.input !== 'string') return []
      return parsePatch(args.input).flatMap((op) =>
        op.kind === 'update' && op.moveTo ? [op.path, op.moveTo] : [op.path],
      )
    default:
      return []
  }
}
// A complete section replaces the waterfall result after all assemble listeners have returned.
export function installRolePrompt(agent: Agent, text: () => string, scope: Context = agent.ctx) {
  scope.systemPrompt.section({ name: 'role-team-role', order: 0, interpolate: false, text })
  let sectionPreserved = true
  let checkComplete = true
  let completeOverride = false
  let assemblyContext: import('@deepseek-ai/dsh-system-prompt').AssembleContext | undefined
  scope.on('system-prompt/change', () => { checkComplete = true })
  scope.on('session/event', (session, event) => {
    if (session.id === agent.id && event.type === 'agent-preset/selected') checkComplete = true
  })
  scope.on('system-prompt/assemble', async (_input, context, next) => {
    const result = await next()
    if (context.scope === agent) {
      if (checkComplete) assemblyContext = context
      sectionPreserved = result.sections.some(s => s.name === 'role-team-role')
    }
    return result
  }, { prepend: true })
  scope.on('agent/pre-step', async (payload, next) => {
    if (payload.agent === agent && checkComplete) {
      // Reuse the host's step/tool-set context. Probe only after registration changes.
      const current = assemblyContext?.signal === payload.signal ? assemblyContext
        : { ...assembleContextFor(agent, payload.signal), modelSelection: payload.modelSelection }
      const final = await scope.systemPrompt.assemble(current)
      completeOverride = sectionPreserved && !final.sections.some(s => s.name === 'role-team-role')
      checkComplete = false
      assemblyContext = undefined
    }
    return next()
  })
  scope.systemPrompt.context({
    name: 'role-team-fallback-profile',
    order: 0,
    interpolate: false,
    required: true,
    text: () => (!sectionPreserved || completeOverride || scope.get('agentPresets')?.composedPreset(agent.ctx) === 'minimal' ? text() : ''),
  })
}

// DSH emits tools/change between unloading a root and selecting its replacement.
export function readToolRegistry<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'TOOL_REGISTRY_UNAVAILABLE') return
    throw error
  }
}

// Include a stable definition only in its owning seat's native or PTC view.
// The unscoped catalog must also enumerate it for tool restriction validation.
export function registerSeatTool(scope: Context, owner: Agent, tool: ToolDefinition, available = () => true) {
  const visible = (viewer?: ScopeKey) => viewer === undefined || (viewer === owner && available())
  scope.tools.include({
    get: (name, viewer) => name === tool.name && visible(viewer) ? tool : undefined,
    getAll: viewer => visible(viewer) ? [tool] : [],
  })
}

export function isolate(agent: Agent, roles: string, active: () => boolean, locale: 'zh' | 'en' = 'zh', team?: 'leader' | 'member', scope: Context = agent.ctx) {
  const tools = scope.tools
  // Mask inherited lookup tools for both native and PTC executors, including late registrations.
  const blocked = (name: string) => blockedTool(name) || (!!team && name.startsWith('schedule_')) || (team === 'member' && (name.startsWith('team_schedule_') || name === 'update_team_brief' || name === 'add_team_member'))
  // A PTC root lists only run_code. Restrict inherited bindings by name even before registration.
  const masked = new Set([...crossSession].flatMap(name => [name, name.replaceAll('_', '-')]))
  if (team) for (const name of ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view']) masked.add(name)
  if (team === 'member') for (const name of ['team_schedule_create', 'team_schedule_change', 'team_schedule_list', 'update_team_brief', 'add_team_member']) masked.add(name)
  tools.restrict({ deny: [...masked] })
  const restrictLookup = () => {
    const inherited = readToolRegistry(() => tools.getAll(scopeParentOf(agent)))
    if (!inherited) return
    const names = inherited.map(t => t.name)
      .filter((name) => blocked(name) && !masked.has(name))
    if (!names.length) return
    for (const name of names) masked.add(name)
    tools.restrict({ deny: names })
  }
  restrictLookup()
  scope.on('tools/change', restrictLookup)
  tools.guard((exec) => {
    if (exec.agent === agent && (!active() || blocked(exec.name)))
      return locale === 'en'
        ? 'Capability unavailable in this role session'
        : '当前角色会话无法使用此工具。'
  })
  // Preserve on-demand MCP catalogs alongside the role's own instructions.
  scope.on('system-prompt/assemble', async (_assembly, context, next) => {
    const result = await next()
    if (context.scope !== agent) return result
    return {
      ...result,
      sections: result.sections.filter(
        (s) =>
          s.name === 'role-team-role' ||
          s.name === 'deployment:persona-prefix' ||
          s.name === 'deployment:persona-suffix' ||
          s.name.startsWith('mcp:') ||
          s.name.startsWith('tools:') ||
          (s.name.startsWith('tool:') && s.name !== 'tool:session-query' && !(team && s.name === 'tool:schedule')),
      ),
    }
  })
  scope.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent !== agent) return next()
    const targets = fileTargets(exec.name, exec.arguments as Record<string, unknown>)
    if (!targets.length) return next()
    const deny = {
      kind: 'deny' as const,
      reason:
        locale === 'en'
          ? 'This path contains private role or session data.'
          : '此路径包含受保护的角色或会话数据。',
    }
    const dirs = scope.get('workingDirectory'),
      fs = scope.get('fs')
    if (!dirs || !fs) return deny
    const cwd = await dirs.ensure(agent, exec.signal)
    const home = resolve(process.env.DSH_HOME?.trim() || resolve(homedir(), '.dsh'))
    const protectedRoots = [
      roles, join(dirname(roles), 'teams'), join(dirname(roles), 'federation'),
      await realpath(home).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return home
        throw e
      }),
    ]
    const sandboxes = roles + '.training-sandboxes'
    for (const file of targets) {
      const physical = fs.processPath(await fs.resolve(file, { cwd, signal: exec.signal }))
      if (!physical || !isAbsolute(physical)) return deny
      if (protectedRoots.some((root) => inside(root, physical) || inside(physical, root))) return deny
      if (
        inside(physical, sandboxes) ||
        (inside(sandboxes, physical) && !(inside(sandboxes, cwd) && inside(cwd, physical)))
      )
        return deny
    }
    return next()
  })
  scope.on('agent/pre-step', async (payload, next) => {
    if (payload.agent === agent && !active()) return { kind: 'reject' }
    return next()
  }, { prepend: true })
}
