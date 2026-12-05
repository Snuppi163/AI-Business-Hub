import {
  Background, Controls, Handle, Position, ReactFlow, ReactFlowProvider, useReactFlow,
  type Connection, type Node, type NodeProps, type OnNodesChange,
} from '@xyflow/react'
import { Copy, Maximize, Minimize, Plus, Redo2, Trash2, Undo2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { dealStages } from '../../../packages/shared/src/index'
import { taskPriorities } from '../../../packages/shared/src/intake'
import {
  newWorkflowNode, portsOf, workflowContextKinds, workflowEffectKind, workflowLimits, workflowNode, workflowNodeType,
  workflowDealStages, workflowSources, type WorkflowCondition, type WorkflowEdge, type WorkflowGraph, type WorkflowIssue,
  type WorkflowNode, type WorkflowNodeType, type WorkflowPort,
} from '../../../packages/shared/src/workflows'
import { stageLabels } from './crm'
import type { MessageKey, Translate } from './i18n'
import { Dialog, Notice } from './ui'
import { issueText, nodeLabels, portLabels, sourceLabels } from './workflow-ui'
import '@xyflow/react/dist/style.css'

type CanvasNode = Node<{
  label: string; typeName: WorkflowNodeType; selected: boolean; issue: boolean; portLabels: Record<WorkflowPort, string>;
}, 'workflow'>

function CanvasBlock({ data }: NodeProps<CanvasNode>) {
  const ports = portsOf(data.typeName)
  return <div className={`wf-node${data.selected ? ' wf-node-selected' : ''}${data.issue ? ' wf-node-invalid' : ''}`} data-kind={data.typeName}>
    {data.typeName !== 'start' && <Handle type="target" position={Position.Left} />}
    <strong>{data.label}</strong>
    {ports.length > 0 && <div className="wf-node-ports">{ports.map((port) => <span key={port}>{data.portLabels[port]}</span>)}</div>}
    {ports.map((port, index) => <Handle key={port} type="source" id={port} position={Position.Right}
      style={{ top: ports.length === 1 ? '50%' : index === 0 ? '32%' : '72%' }} />)}
  </div>
}
const nodeTypes = { workflow: CanvasBlock }

function Canvas({
  graph, selected, issues, editable, t, select, update, connect,
}: {
  graph: WorkflowGraph; selected: string; issues: WorkflowIssue[]; editable: boolean; t: Translate;
  select: (id: string) => void; update: (value: WorkflowGraph) => void; connect: (edge: WorkflowEdge) => void;
}) {
  const [expanded, expand] = useState(false)
  const [dragging, setDragging] = useState<Record<string, { x: number; y: number }>>({})
  const [measured, setMeasured] = useState<Record<string, CanvasNode['measured']>>({})
  const { fitView } = useReactFlow()
  const nodes: CanvasNode[] = graph.nodes.map((node) => ({
    id: node.id, type: 'workflow', position: dragging[node.id] ?? node.position, measured: measured[node.id],
    data: { label: labelNode(node, t), typeName: node.type, selected: selected === node.id,
      issue: issues.some((issue) => issue.nodeId === node.id),
      portLabels: { next: t('wfNext'), yes: t('wfYes'), no: t('wfNo') } },
  }))
  const edges = graph.edges.map((edge) => ({
    id: `${edge.from}:${edge.port}`, source: edge.from, target: edge.to, sourceHandle: edge.port,
    label: edge.port === 'next' ? undefined : t(portLabels[edge.port]), selectable: false,
  }))
  const updateCanvas: OnNodesChange<CanvasNode> = (changes) => {
    const moves = changes.getByType('position')
    if (moves.some((item) => item.position)) setDragging((previous) => {
      const next = { ...previous }
      for (const item of moves) if (item.position) next[item.id] = item.position
      return next
    })
    const sizes = changes.getByType('dimensions')
    if (sizes.some((item) => item.dimensions)) setMeasured((previous) => {
      const next = { ...previous }
      for (const item of sizes) if (item.dimensions) next[item.id] = item.dimensions
      return next
    })
  }
  function connection(item: Connection) {
    if (!item.source || !item.target) return
    connect({ from: item.source, to: item.target, port: (item.sourceHandle ?? 'next') as WorkflowPort })
  }
  return <section className={`wf-canvas-panel${expanded ? ' wf-full-canvas' : ''}`} aria-label={t('wfGraph')}>
    <div className="wf-canvas-bar"><strong>{t('wfGraph')}</strong><div className="wf-actions">
      <button type="button" className="icon-button" title={t('wfFit')} aria-label={t('wfFit')} onClick={() => void fitView({ duration: 180 })}><Maximize size={16} /></button>
      <button type="button" className="button secondary" onClick={() => expand(!expanded)}>
        {expanded ? <Minimize size={16} /> : <Maximize size={16} />}{t(expanded ? 'wfCollapse' : 'wfExpand')}
      </button>
    </div></div>
    <div className="wf-canvas">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView minZoom={0.25} maxZoom={2}
        deleteKeyCode={null} nodesDraggable={editable} nodesConnectable={editable} onNodesChange={updateCanvas}
        ariaLabelConfig={{
          'node.a11yDescription.default': t('wfCanvasHint'), 'node.a11yDescription.keyboardDisabled': t('wfCanvasHint'),
          'edge.a11yDescription.default': t('wfEdgeHint'), 'handle.ariaLabel': t('wfHandle'),
          'controls.ariaLabel': t('wfGraphControls'), 'controls.zoomIn.ariaLabel': t('wfZoomIn'),
          'controls.zoomOut.ariaLabel': t('wfZoomOut'), 'controls.fitView.ariaLabel': t('wfFit'),
          'node.a11yDescription.ariaLiveMessage': ({ x, y }) => `${t('wfGraph')} · ${x}, ${y}`,
        }}
        onNodeClick={(_event, item) => select(item.id)} onConnect={connection}
        onNodeDragStop={(_event, moved) => {
          update({ ...graph, nodes: graph.nodes.map((item) => item.id === moved.id ? { ...item, position: moved.position } : item) })
          setDragging({})
        }} proOptions={{ hideAttribution: true }}>
        <Background gap={24} size={1.2} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  </section>
}

export function labelNode(node: WorkflowNode | undefined, t: Translate) {
  if (!node) return t('wfMissingNode')
  return node.type === 'task' && node.config.title ? node.config.title : t(nodeLabels[node.type])
}

const contextLabels = { none: 'wfNoTarget', lead: 'leads', deal: 'deals' } as const
const fields = { hasDeal: 'wfHasDeal', dealStage: 'wfDealStage', leadStatus: 'wfLeadStatus', agentOutcome: 'wfAgentOutcome' } as const
export const taskLabels: Record<typeof taskPriorities[number], MessageKey> = {
  low: 'priorityLow', normal: 'priorityNormal', high: 'priorityHigh', urgent: 'priorityUrgent',
}
const conditionDefault = {
  hasDeal: { field: 'hasDeal', operator: 'eq', value: true },
  dealStage: { field: 'dealStage', operator: 'eq', value: 'new' },
  leadStatus: { field: 'leadStatus', operator: 'eq', value: 'processed' },
  agentOutcome: { field: 'agentOutcome', operator: 'eq', value: 'completed' },
} as const satisfies Record<WorkflowCondition['field'], WorkflowCondition>

function ConditionFields({ t, value, update }: { t: Translate; value: WorkflowCondition; update: (value: WorkflowCondition) => void }) {
  const choices: { value: string; label: MessageKey }[] = value.field === 'hasDeal'
    ? [{ value: 'true', label: 'wfYes' }, { value: 'false', label: 'wfNo' }]
    : value.field === 'dealStage' ? dealStages.map((stage) => ({ value: stage, label: stageLabels[stage] }))
      : value.field === 'leadStatus' ? [{ value: 'processed', label: 'wfProcessed' }, { value: 'review', label: 'wfReview' }]
        : [{ value: 'completed', label: 'wfComplete' }, { value: 'needs_info', label: 'wfNeedsInfo' }]
  return <>
    <label>{t('wfField')}<select value={value.field} onChange={(event) => update(conditionDefault[event.target.value as WorkflowCondition['field']])}>
      {Object.entries(fields).map(([field, label]) => <option value={field} key={field}>{t(label)}</option>)}
    </select></label>
    <label>{t('wfOperator')}<select value={value.operator} onChange={(event) => update({ ...value, operator: event.target.value as 'eq' | 'neq' })}>
      <option value="eq">{t('wfEq')}</option><option value="neq">{t('wfNeq')}</option>
    </select></label>
    <label>{t('wfValue')}<select value={String(value.value)}
      onChange={(event) => update({ ...value, value: value.field === 'hasDeal' ? event.target.value === 'true' : event.target.value } as WorkflowCondition)}>
      {choices.map((choice) => <option key={choice.value} value={choice.value}>{t(choice.label)}</option>)}
    </select></label>
  </>
}

function NodeSettings({ node, t, close, apply }: {
  node: WorkflowNode; t: Translate; close: () => void; apply: (value: WorkflowNode) => void;
}) {
  const [draft, setDraft] = useState(node)
  const [invalid, setInvalid] = useState(false)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const parsed = workflowNode.safeParse(draft)
    if (parsed.success) apply(parsed.data)
    else setInvalid(true)
  }
  return <Dialog title={t('wfBlockSettings')} t={t} onClose={close}><form className="editor wf-form" onSubmit={submit}>
    {invalid && <Notice t={t}>{t('invalid')}</Notice>}
    {draft.type === 'start' && <>
      <label>{t('wfTrigger')}<select value={draft.config.source} onChange={(event) => {
        const source = event.target.value as typeof workflowSources[number]
        setDraft({ ...draft, config: source === 'manual' ? { source, context: 'none' } : { source } })
      }}>{workflowSources.map((source) => <option key={source} value={source}>{t(sourceLabels[source])}</option>)}</select></label>
      {draft.config.source === 'manual' && <label>{t('wfTarget')}<select value={draft.config.context}
        onChange={(event) => setDraft({ ...draft, config: { source: 'manual', context: event.target.value as typeof workflowContextKinds[number] } })}>
        {workflowContextKinds.map((value) => <option key={value} value={value}>{t(contextLabels[value])}</option>)}
      </select></label>}
    </>}
    {draft.type === 'condition' && <ConditionFields t={t} value={draft.config} update={(config) => setDraft({ ...draft, config })} />}
    {draft.type === 'task' && <>
      <label>{t('taskTitle')}<input required maxLength={120} value={draft.config.title} onChange={(event) => setDraft({ ...draft, config: { ...draft.config, title: event.target.value } })} /></label>
      <label>{t('taskDescription')}<textarea maxLength={350} value={draft.config.description}
        onChange={(event) => setDraft({ ...draft, config: { ...draft.config, description: event.target.value } })} /></label>
      <label>{t('priority')}<select value={draft.config.priority}
        onChange={(event) => setDraft({ ...draft, config: { ...draft.config, priority: event.target.value as typeof taskPriorities[number] } })}>
        {taskPriorities.map((value) => <option key={value} value={value}>{t(taskLabels[value])}</option>)}
      </select></label>
    </>}
    {draft.type === 'wait' && <label>{t('wfSeconds')}<input required type="number" min={1} max={workflowLimits.waitSeconds}
      value={draft.config.seconds} onChange={(event) => setDraft({ ...draft, config: { seconds: Number(event.target.value) } })} /></label>}
    {draft.type === 'stage' && <label>{t('wfDealStage')}<select value={draft.config.stage}
      onChange={(event) => setDraft({ ...draft, config: { stage: event.target.value as typeof workflowDealStages[number] } })}>
      {workflowDealStages.map((value) => <option key={value} value={value}>{t(stageLabels[value])}</option>)}
    </select></label>}
    {draft.type === 'approval' && <p>{t('wfIssueApproval')}</p>}
    <div className="dialog-actions"><button className="button secondary" type="button" onClick={close}>{t('cancel')}</button>
      <button className="button primary" type="submit">{t('save')}</button></div>
  </form></Dialog>
}

export function GraphEditor({
  graph, t, issues, editable, change, undo, redo, canUndo, canRedo,
}: {
  graph: WorkflowGraph; t: Translate; issues: WorkflowIssue[]; editable: boolean; change: (graph: WorkflowGraph) => void;
  undo: () => void; redo: () => void; canUndo: boolean; canRedo: boolean;
}) {
  const [selected, select] = useState(graph.nodes[0]?.id ?? '')
  const [kind, setKind] = useState<WorkflowNodeType>('task')
  const [port, setPort] = useState<WorkflowPort>('next')
  const [destination, setDestination] = useState('')
  const [editId, setEdit] = useState('')
  const [newBlock, setNewBlock] = useState<WorkflowNode | null>(null)
  const active = graph.nodes.find((item) => item.id === selected)
  const editing = newBlock ?? graph.nodes.find((item) => item.id === editId)
  const ports = active ? portsOf(active.type) : []
  const output = ports.includes(port) ? port : ports[0]
  const destinations = graph.nodes.filter((item) => item.id !== active?.id && item.type !== 'start')
  const target = destinations.some((item) => item.id === destination) ? destination : ''
  const add = (source?: WorkflowNode) => {
    if (!editable || graph.nodes.length >= workflowLimits.nodes) return
    const position = { x: (graph.nodes.length % 4) * 240, y: Math.floor(graph.nodes.length / 4) * 120 }
    const item = source ? { ...source, id: crypto.randomUUID(), position } : newWorkflowNode(kind, position)
    if (source) {
      change({ ...graph, nodes: [...graph.nodes, item] })
      select(item.id)
    } else setNewBlock(item)
  }
  const hasOutgoing = (from: string, output: WorkflowPort) => graph.edges.some((edge) => edge.from === from && edge.port === output)
  const connect = (edge: WorkflowEdge) => {
    if (!editable || (graph.edges.length >= workflowLimits.edges && !hasOutgoing(edge.from, edge.port))
      || edge.from === edge.to || graph.nodes.find((node) => node.id === edge.to)?.type === 'start') return
    change({ ...graph, edges: [...graph.edges.filter((item) => item.from !== edge.from || item.port !== edge.port), edge] })
  }
  const canRemove = editable && Boolean(active)
  return <>
    <div className="wf-editor">
      <section className="wf-block-panel">
        <details open>
          <summary>{t('wfBlocks')}</summary>
          {editable && <div className="wf-form">
            <label>{t('wfType')}<select value={kind} onChange={(event) => setKind(event.target.value as WorkflowNodeType)}>
              {workflowNodeType.options.map((type) => <option key={type} value={type}>{t(nodeLabels[type])}</option>)}
            </select></label>
            <button type="button" className="button secondary" disabled={graph.nodes.length >= workflowLimits.nodes} onClick={() => add()}><Plus size={16} />{t('wfAdd')}</button>
          </div>}
          <div role="group" aria-label={t('wfSelect')} className="wf-block-list">{graph.nodes.map((item) =>
            <button type="button" aria-pressed={selected === item.id}
              className={`wf-block-button${issues.some((issue) => issue.nodeId === item.id) ? ' wf-block-bad' : ''}`}
              key={item.id} onClick={() => select(item.id)}>{labelNode(item, t)}</button>)}</div>
        </details>
      </section>
      <section className="wf-properties">
        <h2>{active ? labelNode(active, t) : t('wfBlockSettings')}</h2>
        {editable && <div className="wf-actions">
          <button type="button" className="icon-button" title={t('wfUndo')} aria-label={t('wfUndo')} disabled={!canUndo} onClick={undo}><Undo2 size={17} /></button>
          <button type="button" className="icon-button" title={t('wfRedo')} aria-label={t('wfRedo')} disabled={!canRedo} onClick={redo}><Redo2 size={17} /></button>
          {active && <button type="button" className="button secondary" onClick={() => setEdit(active.id)}>{t('wfBlockSettings')}</button>}
          {active && <button type="button" className="icon-button" title={t('wfCopy')} aria-label={t('wfCopy')}
            disabled={graph.nodes.length >= workflowLimits.nodes || active.type === 'start'} onClick={() => add(active)}><Copy size={17} /></button>}
          {active && <button type="button" className="icon-button" title={t('wfRemove')} aria-label={t('wfRemove')} disabled={!canRemove}
            onClick={() => change({ nodes: graph.nodes.filter((item) => item.id !== active.id),
              edges: graph.edges.filter((edge) => edge.from !== active.id && edge.to !== active.id) })}><Trash2 size={17} /></button>}
        </div>}
        {active && <div className="wf-form">
          <h3>{t('wfConnections')}</h3>
          {graph.edges.filter((edge) => edge.from === active.id || edge.to === active.id).map((edge) => <div className="wf-edge"
            key={`${edge.from}:${edge.port}`}>
            <span>{t(portLabels[edge.port])} · {labelNode(graph.nodes.find((item) => item.id === (edge.from === active.id ? edge.to : edge.from)), t)}</span>
            {editable && <button type="button" className="icon-button" aria-label={t('wfRemoveLink')} title={t('wfRemoveLink')}
              onClick={() => change({ ...graph, edges: graph.edges.filter((item) => item !== edge) })}><Trash2 size={15} /></button>}
          </div>)}
          {editable && output && <>
            <label>{t('wfFrom')}<select value={active.id} onChange={(event) => select(event.target.value)}>
              {graph.nodes.filter((item) => portsOf(item.type).length).map((item) => <option key={item.id} value={item.id}>{labelNode(item, t)}</option>)}
            </select></label>
            <label>{t('wfPort')}<select value={output} onChange={(event) => setPort(event.target.value as WorkflowPort)}>
              {ports.map((item) => <option key={item} value={item}>{t(portLabels[item])}</option>)}
            </select></label>
            <label>{t('wfTo')}<select value={target} onChange={(event) => setDestination(event.target.value)}>
              <option value="">{t('wfSelect')}</option>
              {destinations.map((item) => <option key={item.id} value={item.id}>{labelNode(item, t)}</option>)}
            </select></label>
            <button type="button" className="button secondary" disabled={!target || (graph.edges.length >= workflowLimits.edges && !hasOutgoing(active.id, output))}
              onClick={() => connect({ from: active.id, port: output, to: target })}>
              {t('wfConnect')}
            </button>
          </>}
        </div>}
      </section>
      <ReactFlowProvider><Canvas graph={graph} selected={selected} issues={issues} t={t} editable={editable}
        select={select} update={change} connect={connect} /></ReactFlowProvider>
    </div>
    {issues.length > 0 && <ul className="wf-diagnostics">{issues.map((issue, index) => {
      const item = graph.nodes.find((node) => node.id === issue.nodeId)
      return <li key={index}>{item && <button type="button" className="text-button" onClick={() => select(item.id)}>{labelNode(item, t)}</button>}
        <span>{issueText(issue, t)} {issue.field && <code>{issue.field}</code>}</span></li>
    })}</ul>}
    {editable && editing && <NodeSettings key={editing.id} node={editing} t={t} close={() => { setEdit(''); setNewBlock(null) }}
      apply={(value) => {
        change({ ...graph, nodes: newBlock ? [...graph.nodes, value] : graph.nodes.map((item) => item.id === value.id ? value : item) })
        select(value.id); setEdit(''); setNewBlock(null)
      }} />}
  </>
}

export const actionKinds = workflowEffectKind.options
