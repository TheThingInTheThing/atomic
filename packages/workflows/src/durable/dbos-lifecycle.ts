import { type ConfiguredDbosDurability, configureDbosDurableBackend, type DbosDurableBackend } from "./dbos-backend.js";
import {
	provisionResolvedLocalDbos,
	resolveDbosSystemDatabaseUrl,
	shouldProvisionLocalDbos,
} from "./dbos-local-postgres.js";

export type DbosLifecycleState =
	| "uninitialized"
	| "configured"
	| "launching"
	| "ready"
	| "failed"
	| "shutting_down"
	| "shut_down";

export class DbosDurabilityError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "DbosDurabilityError";
	}
}

export class DbosNotReadyError extends DbosDurabilityError {
	constructor() {
		super("DBOS workflow durability is not ready. Await initializeDurableBackend() before accessing workflows.");
		this.name = "DbosNotReadyError";
	}
}

export class DbosShutdownError extends DbosDurabilityError {
	constructor() {
		super(
			"DBOS workflow durability has been shut down in this process. " +
				"Durable workflows can no longer start; restart Atomic to restore durability.",
		);
		this.name = "DbosShutdownError";
	}
}
type DbosConfigurator = () => Promise<ConfiguredDbosDurability>;
type LocalDbosProvisioner = () => Promise<void>;

/**
 * Default path: resolve the local database first (explicit env URL, embedded
 * Postgres, or the Docker fallback), then configure DBOS against it.
 */
const defaultConfigurator: DbosConfigurator = async () => {
	const systemDatabaseUrl = await resolveDbosSystemDatabaseUrl();
	return await configureDbosDurableBackend(systemDatabaseUrl === undefined ? undefined : { systemDatabaseUrl });
};

// ---------------------------------------------------------------------------
// Process-global lifecycle state
// ---------------------------------------------------------------------------
//
// The DBOS executor and its registered fixed operations are process-global: the SDK's
// operation registry lives on the shared `@dbos-inc/dbos-sdk` module and survives
// across process-preserving host-session replacement (`/new`, `/resume`, `/fork`,
// `/reload` — see #1957/#1958). The workflows extension entry is bundled and
// re-evaluated on those boundaries, so any module-local lifecycle state here would be
// reset and `configureDbosOnce()` would register the fixed `atomicWorkflowHandle` /
// `atomicWorkflowCheckpoint` operations a second time. DBOS rejects the duplicate
// registration, and the factory degrades the whole session to a non-durable
// in-memory backend (issue #2022).
//
// Keeping the lifecycle state in a `globalThis` slot keyed by a well-known
// `Symbol.for(...)` token makes replacement evaluations reuse the original configured
// durability, registered workflow wrappers, and launch/shutdown promises instead of
// re-registering fixed operation names. Actual process exit still flushes and shuts
// the executor down exactly once.
const DBOS_LIFECYCLE_SLOT = Symbol.for("bastani.atomic.workflows.durable.dbos-lifecycle");

interface DbosLifecycleStore {
	configureDurability: DbosConfigurator;
	provisionLocalDbos: LocalDbosProvisioner;
	state: DbosLifecycleState;
	configured?: Promise<ConfiguredDbosDurability>;
	active?: ConfiguredDbosDurability;
	launchPromise?: Promise<void>;
	shutdownPromise?: Promise<void>;
	failure?: DbosDurabilityError;
}

function dbosLifecycleStore(): DbosLifecycleStore {
	const holder = globalThis as unknown as { [DBOS_LIFECYCLE_SLOT]?: DbosLifecycleStore };
	let store = holder[DBOS_LIFECYCLE_SLOT];
	if (store === undefined) {
		store = {
			configureDurability: defaultConfigurator,
			provisionLocalDbos: provisionResolvedLocalDbos,
			state: "uninitialized",
		};
		holder[DBOS_LIFECYCLE_SLOT] = store;
	}
	return store;
}

function durabilityFailure(action: string, error: unknown): DbosDurabilityError {
	const detail = error instanceof Error ? error.message : String(error);
	return new DbosDurabilityError(
		`DBOS workflow durability ${action} failed: ${detail}. Set DBOS_SYSTEM_DATABASE_URL to an existing Postgres when local provisioning is unavailable.`,
		error instanceof Error ? { cause: error } : undefined,
	);
}

export async function configureDbosOnce(): Promise<ConfiguredDbosDurability> {
	const store = dbosLifecycleStore();
	if (store.failure !== undefined) throw store.failure;
	store.configured ??= store
		.configureDurability()
		.then((value) => {
			store.active = value;
			store.state = "configured";
			return value;
		})
		.catch((error: unknown) => {
			store.failure = durabilityFailure("configuration", error);
			store.state = "failed";
			throw store.failure;
		});
	return await store.configured;
}

export async function launchDbosOnce(): Promise<void> {
	const store = dbosLifecycleStore();
	if (store.failure !== undefined) throw store.failure;
	// The executor is process-scoped and stops exactly once, at process exit.
	// Post-shutdown launches must fail loudly instead of returning a backend
	// whose SDK launched marker has been cleared.
	if (store.state === "shutting_down" || store.state === "shut_down") throw new DbosShutdownError();
	const durability = await configureDbosOnce();
	store.launchPromise ??= (async () => {
		store.state = "launching";
		try {
			await durability.launch();
			store.state = "ready";
		} catch (error) {
			if (shouldProvisionLocalDbos(error)) {
				try {
					// DBOS creates an executor before testing connectivity. Tear down the
					// failed executor so retry does not leak a pool or hang shutdown.
					await durability.shutdown();
					await store.provisionLocalDbos();
					await durability.launch();
					store.state = "ready";
					return;
				} catch (provisionError) {
					store.failure = durabilityFailure("local Postgres startup", provisionError);
				}
			} else {
				store.failure = durabilityFailure("launch", error);
			}
			store.state = "failed";
			throw store.failure;
		}
	})();
	await store.launchPromise;
}

export async function getReadyDbosBackend(): Promise<DbosDurableBackend> {
	await launchDbosOnce();
	const store = dbosLifecycleStore();
	if (store.state !== "ready" || store.active === undefined) throw store.failure ?? new DbosNotReadyError();
	return store.active.backend;
}

export function getReadyDbosBackendSync(): DbosDurableBackend | undefined {
	const store = dbosLifecycleStore();
	return store.state === "ready" ? store.active?.backend : undefined;
}

export async function shutdownDbos(): Promise<void> {
	const store = dbosLifecycleStore();
	if (store.shutdownPromise !== undefined) return await store.shutdownPromise;
	const configuredPromise = store.configured;
	if (configuredPromise === undefined) return;
	store.shutdownPromise = (async () => {
		// A backend that never reached "ready" has nothing to flush or stop.
		// `configured`/`launchPromise` memoize rejections, so re-awaiting them
		// unguarded would rethrow the original provisioning failure out of every
		// session dispose — crashing otherwise-successful runs at process exit.
		const durability = await configuredPromise.catch(() => undefined);
		if (durability === undefined) return;
		if (store.launchPromise !== undefined) await store.launchPromise.catch(() => undefined);
		if (store.state !== "ready") return;
		store.state = "shutting_down";
		await durability.backend.flush();
		await durability.shutdown();
		store.state = "shut_down";
	})().catch((error: unknown) => {
		store.failure = durabilityFailure("shutdown", error);
		store.state = "failed";
		throw store.failure;
	});
	await store.shutdownPromise;
}

/**
 * Flush queued durable writes without stopping the process-scoped executor.
 * Used at process-preserving host-session boundaries (`/new`, `/resume`,
 * `/fork`, `/reload`) where the DBOS executor must stay launched.
 */
export async function flushDbos(): Promise<void> {
	const store = dbosLifecycleStore();
	if (store.state !== "ready" || store.active === undefined) return;
	await store.active.backend.flush();
}

export function dbosLifecycleState(): DbosLifecycleState {
	return dbosLifecycleStore().state;
}

/** Reset the process singleton with an explicit configurator for unit tests. */
export function resetDbosLifecycleForTests(
	configurator: DbosConfigurator = defaultConfigurator,
	provisioner: LocalDbosProvisioner = provisionResolvedLocalDbos,
): void {
	const store = dbosLifecycleStore();
	store.state = "uninitialized";
	store.configured = undefined;
	store.active = undefined;
	store.launchPromise = undefined;
	store.shutdownPromise = undefined;
	store.failure = undefined;
	store.configureDurability = configurator;
	store.provisionLocalDbos = provisioner;
}
