// #993: Sidekiq's perform_async reaches the worker's perform (FR10320, FR10321) and Laravel's $listen map gives listener -> event handles edges (FR10322, FR10323); FR10324 is their traceability.
import { describe, expect, it } from 'vitest'
import { indexedRepo, rows, tool, symbolId, withSnapshot } from './helpers.js'

describe('FR10320 and FR10321 Sidekiq enqueues run the worker perform (#993)', () => {
  const files = {
    'app/workers/distribution_worker.rb': 'class DistributionWorker\n  include Sidekiq::Worker\n\n  def perform(status_id)\n    status_id\n  end\nend\n',
    'app/workers/mail_worker.rb': "require_relative 'distribution_worker'\n\nclass MailWorker < DistributionWorker\nend\n",
    'app/services/reblog.rb': "require_relative '../workers/distribution_worker'\nrequire_relative '../workers/mail_worker'\n\nclass Reblog\n  def call(id)\n    DistributionWorker.perform_async(id)\n    DistributionWorker.perform_in(5, id)\n    MailWorker.perform_at(Time.now, id)\n    GhostWorker.perform_async(id)\n  end\nend\n",
  }
  it('FR10320 perform_async, perform_in and perform_at bind the instance method perform, the inherited one too; FR10321 the inbound answer lists the callers', async () => {
    const { dataDir } = await indexedRepo(files)
    const calls = withSnapshot(dataDir, (db) => rows(db, 'calls').filter((r) => r.origin === 'syntax' && r.path === 'app/services/reblog.rb'))
    expect(calls.filter((c) => c.detail?.rule === 'ruby_sidekiq').map((c) => [c.line, c.resolution, c.candidates])).toEqual([
      [6, 'candidate', ['app/workers/distribution_worker:DistributionWorker.perform@app/workers/distribution_worker.rb']],
      [7, 'candidate', ['app/workers/distribution_worker:DistributionWorker.perform@app/workers/distribution_worker.rb']],
      [8, 'candidate', ['app/workers/distribution_worker:DistributionWorker.perform@app/workers/distribution_worker.rb']],
    ])
    // GhostWorker is declared nowhere: its call stays unresolved.
    expect(calls.find((c) => c.line === 9)).toMatchObject({ resolution: 'unresolved' })
    const inbound = tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, 'app/workers/distribution_worker:DistributionWorker.perform'), direction: 'in', types: ['calls'] }).data.relationships as unknown[]
    expect(inbound).toHaveLength(3)
  }, 240000)
})

describe('FR10322 and FR10323 Laravel $listen maps are handles edges (#993)', () => {
  const files = {
    'app/Events/OrderPlaced.php': '<?php\nnamespace App\\Events;\n\nclass OrderPlaced {}\n',
    'app/Listeners/SendReceipt.php': '<?php\nnamespace App\\Listeners;\n\nuse App\\Events\\OrderPlaced;\n\nclass SendReceipt\n{\n    public function handle(OrderPlaced $e): void {}\n}\n',
    'app/Listeners/Audit.php': '<?php\nnamespace App\\Listeners;\n\nclass Audit\n{\n    public function __invoke($e): void {}\n}\n',
    'app/Providers/EventServiceProvider.php': [
      '<?php', 'namespace App\\Providers;', '', 'use App\\Events\\OrderPlaced;', 'use App\\Listeners\\SendReceipt;', 'use App\\Listeners\\Audit;', 'use App\\Listeners\\Missing;', 'use Illuminate\\Foundation\\Support\\Providers\\EventServiceProvider as ServiceProvider;', '',
      'class EventServiceProvider extends ServiceProvider', '{', '    protected $listen = [', '        OrderPlaced::class => [', '            SendReceipt::class,', '            Audit::class,', '            Missing::class,', '        ],', '        Ghost::class => [SendReceipt::class],', '    ];', '}', '',
    ].join('\n'),
  }
  it('FR10322 each listener handle (else __invoke) handles its event; FR10323 a listener or event the repository lacks stays unresolved with its reason', async () => {
    const { dataDir } = await indexedRepo(files)
    const handles = withSnapshot(dataDir, (db) => rows(db, 'handles').filter((r) => r.detail?.rule === 'laravel_listener').map((r) => `${r.resolution} ${r.line} ${r.from} -> ${r.to}`))
    expect(handles.sort()).toEqual([
      'resolved 14 App.Listeners.SendReceipt.handle -> App.Events.OrderPlaced',
      'resolved 15 App.Listeners.Audit.__invoke -> App.Events.OrderPlaced',
      'unresolved 16 app/Providers/EventServiceProvider -> null',
      'unresolved 18 app/Providers/EventServiceProvider -> null',
    ])
  }, 240000)
})
