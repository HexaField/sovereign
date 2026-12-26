// Forge ontology — the `sovereign-forge` AD4M perspective.
//
// One namespace (`forge://`), eleven SHACL subject classes, registered when the
// perspective is first opened (ad4m-perspective.ts):
//
//   Task         task://<uuid>        rdf://type forge://Task
//   WorkStream   (a Task)             rdf://type forge://WorkStream, in addition
//   RelatedEdge  forge-edge://<uuid>  rdf://type forge://RelatedEdge
//   ForgeView    forge-view://<uuid>  rdf://type forge://ForgeView
//   NodeCategory forge-category://<membrane>/<source>/<node id>  rdf://type forge://NodeCategory
//   NodePlace    forge-place://<membrane>/<source>/<node or stream id>  rdf://type forge://NodePlace
//   Decision     forge-decision://<membrane>/<uuid>  rdf://type forge://Decision
//   Action       forge-action://<membrane>/<uuid>  rdf://type forge://Action
//   GoalItem        goal://<uuid>, goal://stream/<task id>  rdf://type forge://GoalItem
//   GoalAssessment  goal-assessment://<uuid>           rdf://type forge://GoalAssessment (many per goal)
//
// Subtasks are one link per pair, parent → child: `forge://subtask`.
// Scalar values are AD4M string literals; provider and filters are JSON text
// in a string literal. Property names avoid the executor's synthetic instance
// fields (id, createdAt, updatedAt, author, timestamp): it refuses classes that
// reuse them, so the timestamps are `created` / `updated`.

export const FORGE_PERSPECTIVE_NAME = 'sovereign-forge'

export const RDF_TYPE = 'rdf://type'

export const T = {
  Task: 'forge://Task',
  WorkStream: 'forge://WorkStream',
  RelatedEdge: 'forge://RelatedEdge',
  ForgeView: 'forge://ForgeView',
  NodeCategory: 'forge://NodeCategory',
  NodePlace: 'forge://NodePlace',
  Decision: 'forge://Decision',
  Action: 'forge://Action',
  GoalItem: 'forge://GoalItem',
  GoalAssessment: 'forge://GoalAssessment'
} as const

export const P = {
  name: 'forge://name',
  state: 'forge://state',
  transientState: 'forge://transientState',
  description: 'forge://description',
  tag: 'forge://tag',
  createdAt: 'forge://createdAt',
  updatedAt: 'forge://updatedAt',
  threadId: 'forge://threadId',
  membrane: 'forge://membrane',
  providerKind: 'forge://providerKind',
  providerKey: 'forge://providerKey',
  provider: 'forge://provider',
  subtask: 'forge://subtask',
  // RelatedEdge
  from: 'forge://from',
  to: 'forge://to',
  reason: 'forge://reason',
  confidence: 'forge://confidence',
  source: 'forge://source',
  kind: 'forge://kind',
  accepted: 'forge://accepted',
  // ForgeView
  title: 'forge://title',
  repo: 'forge://repo',
  filters: 'forge://filters',
  height: 'forge://height',
  position: 'forge://position',
  // NodeCategory (also membrane, source, reason, createdAt)
  node: 'forge://node',
  category: 'forge://category',
  // NodePlace (also membrane, node, source, reason, createdAt); concept is JSON
  concept: 'forge://concept',
  label: 'forge://label',
  milestone: 'forge://milestone',
  sprint: 'forge://sprint',
  // Decision (also membrane, threadId, createdAt); options and origin are JSON
  question: 'forge://question',
  context: 'forge://context',
  options: 'forge://options',
  origin: 'forge://origin',
  group: 'forge://group',
  decisionStatus: 'forge://decisionStatus',
  resolution: 'forge://resolution',
  resolvedAt: 'forge://resolvedAt',
  createdBy: 'forge://createdBy',
  // Action (also membrane, group, threadId, origin, createdBy, createdAt)
  what: 'forge://what',
  why: 'forge://why',
  how: 'forge://how',
  actionStatus: 'forge://actionStatus',
  note: 'forge://note',
  doneAt: 'forge://doneAt',
  // GoalItem (also membrane, createdBy, createdAt); anchor, source and verdict are JSON text, targetConcept is many
  anchor: 'forge://anchor',
  parent: 'forge://parent',
  targetConcept: 'forge://targetConcept',
  intentionSource: 'forge://intentionSource',
  driftVerdict: 'forge://driftVerdict',
  // GoalAssessment
  goalStatus: 'forge://goalStatus',
  progressDone: 'forge://progressDone',
  progressTotal: 'forge://progressTotal',
  progressBlocked: 'forge://progressBlocked',
  // GoalAssessment (also membrane, title, confidence)
  blockers: 'forge://blockers',
  openQuestions: 'forge://openQuestions',
  basisHash: 'forge://basisHash',
  goal: 'forge://goal',
  stateLine: 'forge://stateLine',
  stateText: 'forge://stateText',
  drift: 'forge://drift',
  assessedAt: 'forge://assessedAt'
} as const

/** Single-valued string literal property. */
function scalar(name: string, pathIri: string, required = false) {
  return {
    path: pathIri,
    name,
    datatype: 'xsd://string',
    ...(required ? { min_count: 1 } : {}),
    max_count: 1,
    writable: true,
    setter: [{ action: 'setSingleTarget', source: 'this', predicate: pathIri, target: 'value' }]
  }
}

/** Multi-valued property (literals or IRIs). */
function collection(name: string, pathIri: string, nodeKind?: 'IRI') {
  return {
    path: pathIri,
    name,
    ...(nodeKind ? { node_kind: nodeKind } : { datatype: 'xsd://string' }),
    collection: true,
    adder: [{ action: 'addLink', source: 'this', predicate: pathIri, target: 'value' }],
    remover: [{ action: 'removeLink', source: 'this', predicate: pathIri, target: 'value' }]
  }
}

function typed(targetClass: string) {
  return {
    target_class: targetClass,
    constructor_actions: [{ action: 'addLink', source: 'this', predicate: RDF_TYPE, target: targetClass }],
    destructor_actions: [{ action: 'removeLink', source: 'this', predicate: RDF_TYPE, target: targetClass }]
  }
}

const TASK_PROPERTIES = [
  scalar('name', P.name, true),
  scalar('state', P.state, true),
  scalar('transientState', P.transientState),
  scalar('description', P.description),
  collection('tags', P.tag),
  scalar('created', P.createdAt, true),
  scalar('updated', P.updatedAt),
  scalar('threadId', P.threadId),
  scalar('membrane', P.membrane),
  scalar('providerKind', P.providerKind),
  scalar('providerKey', P.providerKey),
  scalar('provider', P.provider),
  collection('subtasks', P.subtask, 'IRI')
]

export const FORGE_SHACL_CLASSES: Record<string, object> = {
  Task: { ...typed(T.Task), properties: TASK_PROPERTIES },
  WorkStream: { ...typed(T.WorkStream), properties: TASK_PROPERTIES },
  RelatedEdge: {
    ...typed(T.RelatedEdge),
    properties: [
      scalar('from', P.from, true),
      scalar('to', P.to, true),
      scalar('kind', P.kind),
      scalar('accepted', P.accepted),
      scalar('reason', P.reason),
      scalar('confidence', P.confidence),
      scalar('source', P.source, true),
      scalar('membrane', P.membrane),
      scalar('created', P.createdAt, true)
    ]
  },
  ForgeView: {
    ...typed(T.ForgeView),
    properties: [
      scalar('membrane', P.membrane, true),
      scalar('title', P.title, true),
      collection('repos', P.repo),
      scalar('filters', P.filters),
      scalar('height', P.height),
      scalar('position', P.position)
    ]
  },
  NodeCategory: {
    ...typed(T.NodeCategory),
    properties: [
      scalar('membrane', P.membrane, true),
      scalar('node', P.node, true),
      scalar('category', P.category, true),
      scalar('source', P.source, true),
      scalar('reason', P.reason),
      scalar('created', P.createdAt, true)
    ]
  },
  NodePlace: {
    ...typed(T.NodePlace),
    properties: [
      scalar('membrane', P.membrane, true),
      scalar('node', P.node, true),
      scalar('source', P.source, true),
      scalar('concept', P.concept),
      scalar('label', P.label),
      scalar('milestone', P.milestone),
      scalar('sprint', P.sprint),
      scalar('reason', P.reason),
      scalar('created', P.createdAt, true)
    ]
  },
  Decision: {
    ...typed(T.Decision),
    properties: [
      scalar('membrane', P.membrane, true),
      scalar('question', P.question, true),
      scalar('context', P.context),
      scalar('options', P.options),
      scalar('origin', P.origin),
      scalar('group', P.group),
      scalar('threadId', P.threadId),
      scalar('decisionStatus', P.decisionStatus, true),
      scalar('resolution', P.resolution),
      scalar('resolved', P.resolvedAt),
      scalar('createdBy', P.createdBy),
      scalar('created', P.createdAt, true)
    ]
  },
  Action: {
    ...typed(T.Action),
    properties: [
      scalar('membrane', P.membrane, true),
      scalar('what', P.what, true),
      scalar('why', P.why),
      scalar('how', P.how),
      scalar('origin', P.origin),
      scalar('group', P.group),
      scalar('threadId', P.threadId),
      scalar('actionStatus', P.actionStatus, true),
      scalar('note', P.note),
      scalar('done', P.doneAt),
      scalar('createdBy', P.createdBy),
      scalar('created', P.createdAt, true)
    ]
  },
  GoalItem: {
    ...typed(T.GoalItem),
    properties: [
      scalar('membrane', P.membrane, true),
      scalar('anchor', P.anchor, true),
      scalar('intentionSource', P.intentionSource, true),
      scalar('parent', P.parent),
      collection('targetConcepts', P.targetConcept),
      scalar('driftVerdict', P.driftVerdict),
      scalar('createdBy', P.createdBy, true),
      scalar('created', P.createdAt, true)
    ]
  },
  GoalAssessment: {
    ...typed(T.GoalAssessment),
    properties: [
      scalar('goal', P.goal, true),
      scalar('membrane', P.membrane, true),
      scalar('title', P.title, true),
      scalar('status', P.goalStatus, true),
      scalar('progressDone', P.progressDone, true),
      scalar('progressTotal', P.progressTotal, true),
      scalar('progressBlocked', P.progressBlocked, true),
      scalar('stateLine', P.stateLine, true),
      scalar('stateText', P.stateText, true),
      scalar('drift', P.drift),
      scalar('openQuestions', P.openQuestions),
      scalar('blockers', P.blockers),
      scalar('confidence', P.confidence, true),
      scalar('basisHash', P.basisHash, true),
      scalar('assessed', P.assessedAt, true)
    ]
  }
}
