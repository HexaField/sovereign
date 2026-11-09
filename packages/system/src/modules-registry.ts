// Default module registry — declares every well-known Sovereign module to
// the system module so health/architecture endpoints know the full topology.
// Kept here so the entry point doesn't carry a long flat list of metadata.

import type { SystemModule } from './system.js'

export function registerDefaultModules(system: SystemModule): void {
  system.registerModule({
    name: 'scheduler',
    status: 'healthy',
    subscribes: ['scheduler.job.*'],
    publishes: ['scheduler.job.due', 'scheduler.job.started', 'scheduler.job.completed', 'scheduler.job.failed']
  })
  system.registerModule({
    name: 'orgs',
    status: 'healthy',
    subscribes: [],
    publishes: ['org.created', 'org.updated', 'org.deleted']
  })
  system.registerModule({
    name: 'files',
    status: 'healthy',
    subscribes: [],
    publishes: ['file.created', 'file.changed', 'file.deleted']
  })
  system.registerModule({
    name: 'git',
    status: 'healthy',
    subscribes: [],
    publishes: ['git.commit', 'git.push', 'git.pull', 'git.branch.created', 'git.branch.switched']
  })
  system.registerModule({
    name: 'terminal',
    status: 'healthy',
    subscribes: [],
    publishes: ['terminal.created', 'terminal.closed']
  })
  system.registerModule({
    name: 'worktrees',
    status: 'healthy',
    subscribes: [],
    publishes: ['worktree.created', 'worktree.removed']
  })
  system.registerModule({
    name: 'config',
    status: 'healthy',
    subscribes: ['config.changed'],
    publishes: ['config.changed']
  })
  system.registerModule({
    name: 'issues',
    status: 'healthy',
    subscribes: [],
    publishes: ['issue.created', 'issue.updated', 'issue.comment.added', 'issue.synced']
  })
  system.registerModule({
    name: 'radicle',
    status: 'healthy',
    subscribes: [],
    publishes: [
      'radicle.repo.init',
      'radicle.repo.cloned',
      'radicle.repo.pulled',
      'radicle.repo.pushed',
      'radicle.peer.connected'
    ]
  })
  system.registerModule({
    name: 'planning',
    status: 'healthy',
    subscribes: ['issue.*'],
    publishes: ['planning.graph.updated']
  })
  system.registerModule({ name: 'chat', status: 'healthy', subscribes: [], publishes: [] })
  system.registerModule({ name: 'threads', status: 'healthy', subscribes: [], publishes: [] })
  system.registerModule({ name: 'voice', status: 'healthy', subscribes: [], publishes: [] })
  system.registerModule({
    name: 'recordings',
    status: 'healthy',
    subscribes: [],
    publishes: ['recording.created', 'recording.deleted']
  })
  system.registerModule({
    name: 'meetings',
    status: 'healthy',
    subscribes: ['meeting.transcript.completed'],
    publishes: ['meeting.created', 'meeting.updated', 'meeting.deleted', 'meeting.summary.completed']
  })
  system.registerModule({
    name: 'notifications',
    status: 'healthy',
    subscribes: ['*'],
    publishes: ['notification.created']
  })
}
