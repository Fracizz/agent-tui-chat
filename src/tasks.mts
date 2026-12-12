import type { TerminalSubagent } from './protocol.mts'

export type TerminalTaskNode = { task: TerminalSubagent; children: TerminalTaskNode[] }

/** 只展示可以从主会话抵达的行。子会话可能先于父会话出现，不能因此把它挂到根上。 */
export function terminalTaskTree(tasks: readonly TerminalSubagent[]): TerminalTaskNode[] {
  const nodes = new Map<string, TerminalTaskNode | null>()
  for (const task of tasks) {
    if (task.id) nodes.set(task.id, nodes.has(task.id) ? null : { task, children: [] })
  }
  const roots: TerminalTaskNode[] = []
  for (const node of nodes.values()) {
    if (!node) continue
    const parent = node.task.parentId
    if (parent === undefined) roots.push(node)
    else nodes.get(parent)?.children.push(node)
  }
  return roots
}
