// The "description to code" items (#248, FR2200): a description written without the target's identifier words, and the symbols
// that satisfy it, as [file, qualified name] pairs in the parity fixture (TypeORM 3d55188, src/). The author wrote them from the
// fixture's code before any tool was asked; they are not hand-reviewed (README names the fixed sample for the owner's check).
const E = 'src/error/', D = 'src/decorator/', O = 'src/find-options/operator/', U = 'src/util/', C = 'src/commands/'
const driverEscape = ['aurora-mysql/AuroraMysqlDriver', 'cockroachdb/CockroachDriver', 'mongodb/MongoDriver', 'mysql/MysqlDriver', 'postgres/PostgresDriver',
  'oracle/OracleDriver', 'sap/SapDriver', 'react-native/ReactNativeDriver', 'sqlite-abstract/AbstractSqliteDriver', 'spanner/SpannerDriver', 'sqlserver/SqlServerDriver']
  .map((p) => [`src/driver/${p}.ts`, `${p.split('/')[1]}.escape`])
const err = (name, description) => ({ description, truth: [[`${E}${name}.ts`, name]] })

export const items = [
  // utilities
  { description: 'Rewrite text so that each uppercase letter is replaced by an underscore followed by its small form.', truth: [[`${U}StringUtils.ts`, 'snakeCase']] },
  { description: 'Join the pieces of a phrase separated by dashes, spaces or underscores into one token, capitalising every piece after the first.', truth: [[`${U}StringUtils.ts`, 'camelCase']] },
  { description: 'Make each word start with a capital letter and the rest of its letters small.', truth: [[`${U}StringUtils.ts`, 'titleCase']] },
  { description: 'Split a list into consecutive pieces holding at most a given number of elements.', truth: [[`${U}OrmUtils.ts`, 'OrmUtils.chunk']] },
  { description: 'Build a dictionary out of one list of keys and one list of values lined up by position.', truth: [[`${U}OrmUtils.ts`, 'OrmUtils.zipObject']] },
  { description: 'Decide whether two values of any shape hold identical content, descending into nested structures.', truth: [[`${U}OrmUtils.ts`, 'OrmUtils.deepCompare']] },
  { description: 'Overlay several nested structures onto a target, combining inner objects key by key instead of replacing them.', truth: [[`${U}OrmUtils.ts`, 'OrmUtils.mergeDeep']] },
  { description: 'Check whether a release number written with dots is at least as new as another one.', truth: [[`${U}VersionUtils.ts`, 'VersionUtils.isGreaterOrEqual']] },
  { description: 'Compute the 160-bit message digest of a text and return it as hexadecimal.', truth: [[`${U}RandomGenerator.ts`, 'RandomGenerator.sha1'], [`${U}StringUtils.ts`, 'hash']] },
  { description: 'Neutralise characters that carry special meaning in a pattern language by putting a backslash before each of them.', truth: [[`${U}escapeRegExp.ts`, 'escapeRegExp']] },
  { description: 'Turn a location on disk into a stable fixed-length label usable for a database object, identical on Windows and POSIX.', truth: [[`${U}PathUtils.ts`, 'filepathToName']] },
  { description: 'Compute a processing sequence for named items in which every one comes after the things it relies on, failing when they form a loop.', truth: [[`${U}DepGraph.ts`, 'DepGraph.overallOrder'], ['src/persistence/SubjectTopoligicalSorter.ts', 'SubjectTopoligicalSorter.toposort']] },
  { description: 'Make a folder together with any missing parent folders.', truth: [[`${C}CommandUtils.ts`, 'CommandUtils.createDirectories']] },
  { description: 'Colourise query text for terminal output so that its keywords stand out.', truth: [['src/platform/PlatformTools.ts', 'PlatformTools.highlightSql']] },
  { description: 'Take a settings document made of KEY=value lines and put those entries into the running process\'s surroundings.', truth: [['src/platform/PlatformTools.ts', 'PlatformTools.dotenv']] },
  { description: 'Accept either a sequence or a dictionary of items and always give back a sequence.', truth: [[`${U}ObjectUtils.ts`, 'ObjectUtils.mixedListToArray']] },
  { description: 'Render a calendar day as year-month-day text.', truth: [[`${U}DateUtils.ts`, 'DateUtils.mixedDateToDateString']] },
  { description: 'Run a chain of conversion functions over a stored datum when it comes back out of the database.', truth: [[`${U}ApplyValueTransformers.ts`, 'ApplyValueTransformers.transformFrom']] },
  { description: 'Require a module or package by name, giving helpful advice when a known optional database package is absent.', truth: [['src/platform/PlatformTools.ts', 'PlatformTools.load']] },
  // schema change scripts and the database link
  { description: 'Apply, one after another, every schema change script that has not been recorded as done.', truth: [['src/migration/MigrationExecutor.ts', 'MigrationExecutor.executePendingMigrations']] },
  { description: 'Reverse the most recently applied schema change script.', truth: [['src/migration/MigrationExecutor.ts', 'MigrationExecutor.undoLastMigration']] },
  { description: 'Make the database layout match the entity definitions, optionally wiping everything first.', truth: [['src/data-source/DataSource.ts', 'DataSource.synchronize']] },
  { description: 'Wrap a column or table label in the quote characters the target database expects.', truth: [['src/driver/Driver.ts', 'Driver.escape'], ...driverEscape] },
  { description: 'Finds and loads database settings from a config file, an environment file or process variables in the application root.', truth: [['src/connection/ConnectionOptionsReader.ts', 'ConnectionOptionsReader']] },
  // failures
  err('MissingPrimaryColumnError', 'Failure raised when a table definition lacks any key that uniquely identifies its rows.'),
  err('TransactionAlreadyStartedError', 'Failure raised on trying to begin a unit of work on a link where one is still open.'),
  err('TransactionNotStartedError', 'Failure raised when committing or rolling back a unit of work that was never opened.'),
  err('OptimisticLockVersionMismatchError', 'Failure raised when a revision-number guard against concurrent writers finds a different number than expected.'),
  err('InsertValuesMissingError', 'Failure raised when a statement that adds rows is executed with nothing to add.'),
  err('LimitOnUpdateNotSupportedError', 'Failure raised when the backing database cannot cap how many rows a modification statement affects.'),
  err('DriverPackageNotInstalledError', 'Failure raised when the module needed to talk to a chosen database engine cannot be found, advising which one to fetch with npm.'),
  err('CircularRelationsError', 'Failure raised when links between record types form a loop so rows cannot be written in any sequence, advising to permit empty values somewhere in the chain.'),
  err('CannotAttachTreeChildrenEntityError', 'Failure raised when a hierarchical record is stored before its parent has been written to the database.'),
  err('NestedSetMultipleRootError', 'Failure raised when a left-right numbered hierarchy is given more than one topmost record.'),
  err('InitializedRelationError', 'Failure raised when a property that links to other records is pre-filled with an empty list in the class body.'),
  err('ReturningStatementNotSupportedError', 'Failure raised when the caller asks for rows to be echoed back from a write on an engine other than MS SQL, Postgres or MariaDB.'),
  err('PessimisticLockTransactionRequiredError', 'Failure raised when a row-level exclusive hold is requested but no unit of work is open.'),
  { description: 'Failure raised when a statement is sent through a connection handle that was returned to its pool earlier.', truth: [[`${E}QueryRunnerAlreadyReleasedError.ts`, 'QueryRunnerAlreadyReleasedError'], [`${E}QueryRunnerProviderAlreadyReleasedError.ts`, 'QueryRunnerProviderAlreadyReleasedError']] },
  err('QueryFailedError', 'Failure that wraps the message of the database client and keeps the statement text and its bound values.'),
  err('MissingDriverError', 'Failure raised when the configured database type is unknown, listing the supported ones.'),
  err('CannotReflectMethodParameterTypeError', 'Failure raised when emitted decorator metadata fails to tell what kind of value a function argument has.'),
  // annotations
  { description: 'Annotation that makes a property receive the timestamp of the moment its row is first inserted.', truth: [[`${D}columns/CreateDateColumn.ts`, 'CreateDateColumn']] },
  { description: 'Annotation for a property holding a revision counter that increases on every save.', truth: [[`${D}columns/VersionColumn.ts`, 'VersionColumn']] },
  { description: 'Annotation for a property that records when a row was flagged as gone without being erased.', truth: [[`${D}columns/DeleteDateColumn.ts`, 'DeleteDateColumn']] },
  { description: 'Annotation marking a method to be called just ahead of an entity\'s first write.', truth: [[`${D}listeners/BeforeInsert.ts`, 'BeforeInsert']] },
  { description: 'Annotation that registers a class as an observer of entity lifecycle changes.', truth: [[`${D}listeners/EventSubscriber.ts`, 'EventSubscriber']] },
  { description: 'Annotation asking the database to build a lookup structure over one or more columns.', truth: [[`${D}Index.ts`, 'Index']] },
  { description: 'Annotation forbidding repeated values in a column or in a combination of columns.', truth: [[`${D}Unique.ts`, 'Unique']] },
  // find operators and the query builders
  { description: 'Matcher selecting values lying inside an inclusive range given by two bounds.', truth: [[`${O}Between.ts`, 'Between']] },
  { description: 'Matcher selecting rows whose field holds no value at all.', truth: [[`${O}IsNull.ts`, 'IsNull']] },
  { description: 'Pattern matcher for text that disregards whether letters are capital or small.', truth: [[`${O}ILike.ts`, 'ILike']] },
  { description: 'Matcher for list-typed fields that holds when every supplied element is present.', truth: [[`${O}ArrayContains.ts`, 'ArrayContains']] },
  { description: 'Operator letting the caller inject hand-written SQL into a condition.', truth: [[`${O}Raw.ts`, 'Raw']] },
  { description: 'Make a statement that adds rows silently skip those that collide with existing keys.', truth: [['src/query-builder/InsertQueryBuilder.ts', 'InsertQueryBuilder.orIgnore']] },
  { description: 'Fetch one page of records together with the total that exist without paging.', truth: [['src/query-builder/SelectQueryBuilder.ts', 'SelectQueryBuilder.getManyAndCount'], ['src/entity-manager/EntityManager.ts', 'EntityManager.findAndCount'], ['src/repository/Repository.ts', 'Repository.findAndCount']] },
  { description: 'Bring in a related entity\'s rows even when some parents have none, and populate the property with them.', truth: [['src/query-builder/SelectQueryBuilder.ts', 'SelectQueryBuilder.leftJoinAndSelect']] },
  { description: 'Wrapper that groups condition pieces into one parenthesised unit.', truth: [['src/query-builder/Brackets.ts', 'Brackets']] },
  // entity manager and the rest
  { description: 'Add a number to a numeric field of every row matching a condition.', truth: [['src/entity-manager/EntityManager.ts', 'EntityManager.increment'], ['src/repository/Repository.ts', 'Repository.increment']] },
  { description: 'Write rows, changing those that already exist for the given conflict columns.', truth: [['src/entity-manager/EntityManager.ts', 'EntityManager.upsert'], ['src/repository/Repository.ts', 'Repository.upsert']] },
  { description: 'Flag records as gone by stamping a time on them instead of erasing them.', truth: [['src/entity-manager/EntityManager.ts', 'EntityManager.softRemove'], ['src/entity-manager/EntityManager.ts', 'EntityManager.softDelete'], ['src/repository/Repository.ts', 'Repository.softRemove'], ['src/repository/Repository.ts', 'Repository.softDelete']] },
  { description: 'Collect everything above a node in a hierarchical store, up to the top.', truth: [['src/repository/TreeRepository.ts', 'TreeRepository.findAncestors']] },
  { description: 'Turn flat rows returned by the database into object graphs.', truth: [['src/query-builder/transformer/RawSqlResultsToEntityTransformer.ts', 'RawSqlResultsToEntityTransformer.transform']] },
  { description: 'Output sink that appends every message to a text document on disk.', truth: [['src/logger/FileLogger.ts', 'FileLogger']] },
  { description: 'Output sink printing syntax-coloured statements to the terminal.', truth: [['src/logger/AdvancedConsoleLogger.ts', 'AdvancedConsoleLogger']] },
  { description: 'Store for memoised statement outputs kept in an external in-memory key-value server.', truth: [['src/cache/RedisQueryResultCache.ts', 'RedisQueryResultCache']] },
  { description: 'Store for memoised statement outputs kept in a table of the same database.', truth: [['src/cache/DbQueryResultCache.ts', 'DbQueryResultCache']] },
  { description: 'Terminal task that removes every table from the database.', truth: [[`${C}SchemaDropCommand.ts`, 'SchemaDropCommand']] },
  { description: 'Terminal task that empties the stored statement results.', truth: [[`${C}CacheClearCommand.ts`, 'CacheClearCommand']] },
  { description: 'Terminal task that scaffolds a new project with sample settings and a sample record type.', truth: [[`${C}InitCommand.ts`, 'InitCommand']] },
  { description: 'Notify observers that a record is about to be written for the first time, waiting for asynchronous handlers.', truth: [['src/subscriber/Broadcaster.ts', 'Broadcaster.broadcastBeforeInsertEvent']] },
  { description: 'Decide the title for the intermediate storage of a many-to-many association from the two owners\' titles.', truth: [['src/naming-strategy/DefaultNamingStrategy.ts', 'DefaultNamingStrategy.joinTableName']] },
].map((it, i) => ({ id: `D${String(i + 1).padStart(2, '0')}`, ...it }))

/** The fixed-seed sample of items for the owner's spot check (seed 248, mulberry32 shuffle, the first ten); `description.mjs --sample` prints it. */
export function sample(n = 10, seed = 248) {
  let a = seed >>> 0
  const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const order = items.map((_, i) => i)
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]] }
  return order.slice(0, n).sort((x, y) => x - y).map((i) => items[i])
}
