import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import type { ConfiguredDbosDurability, DbosSdkHandle } from "../../packages/workflows/src/durable/dbos-backend.js";
import { DbosDurableBackend } from "../../packages/workflows/src/durable/dbos-backend.js";
import { resetDbosLifecycleForTests } from "../../packages/workflows/src/durable/dbos-lifecycle.js";

function sdk(events: string[]): DbosSdkHandle {
	return {
		launch: async () => {},
		shutdown: async () => {},
		startWorkflow: async () => {
			events.push("start");
		},
		retrieveWorkflow: async () => undefined,
		cancelWorkflow: async () => {},
		resumeWorkflow: async () => {},
		listAllWorkflows: async () => [],
		listStepRecords: async () => [],
		recordStepOutput: async () => {
			events.push("record");
		},
		deleteWorkflowData: async () => {},
	};
}

function configured(events: string[]): ConfiguredDbosDurability {
	return {
		backend: new DbosDurableBackend(sdk(events)),
		launch: async () => {
			events.push("launch");
		},
		shutdown: async () => {
			events.push("shutdown");
		},
	};
}

const LIFECYCLE_SPEC = "../../packages/workflows/src/durable/dbos-lifecycle.js";

afterEach(() => resetDbosLifecycleForTests());

test("issue #2022: a freshly re-evaluated lifecycle module reuses the process-global DBOS registration instead of re-registering", async () => {
	const events: string[] = [];
	let configurationCalls = 0;

	// First host-session: the original extension evaluation configures and launches DBOS.
	resetDbosLifecycleForTests(async () => {
		configurationCalls += 1;
		return configured(events);
	});
	const first: typeof import("../../packages/workflows/src/durable/dbos-lifecycle.js") = await import(
		`${LIFECYCLE_SPEC}?generation=1`
	);
	const firstBackend = await first.getReadyDbosBackend();
	assert.equal(configurationCalls, 1);

	// `/new` reloads the workflows extension bundle, re-evaluating the lifecycle
	// module with FRESH module-local state (verbatim duplicate-registration probe in
	// #2022). Bundle clearing must not re-run configureDbosDurableBackend(), which
	// would re-register fixed operation names into the shared DBOS registry.
	const second: typeof import("../../packages/workflows/src/durable/dbos-lifecycle.js") = await import(
		`${LIFECYCLE_SPEC}?generation=2`
	);
	const secondBackend = await second.getReadyDbosBackend();

	// The replacement session stays on the same configured backend; the fixed workflow
	// operations are registered exactly once, and DBOS is launched exactly once.
	assert.equal(configurationCalls, 1, "configurator re-ran on replacement evaluation");
	assert.equal(secondBackend, firstBackend, "replacement session reuses the original process-global backend");
	assert.equal(events.filter((event) => event === "launch").length, 1, "DBOS launched more than once");
	assert.equal(first.dbosLifecycleState(), "ready");
	assert.equal(second.dbosLifecycleState(), "ready");
});
