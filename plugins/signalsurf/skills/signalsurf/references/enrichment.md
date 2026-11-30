# Fill existing fields through native Enrich

Read this procedure for lookup-based completion of supported existing Sheet columns, Record fields or List members. Supplied facts and deterministic edits use ordinary destination updates. Research-only requests create no Records or persistent Enrich configuration.

1. Inspect the owning destination schema, exact requested fields and saved bindings with `enrichment_query` action `list`. Prefer native Enrich over separate row-by-row research and manual writeback. Reuse the exact saved field key/instruction and binding for this scope; `enrichment_manage` action `enable` is only for a missing binding or an explicitly requested settings change.
2. Keep the requested selection and approved cost bounds. Preserve populated values unless refresh was requested. Primary, protected and unsupported fields do not become eligible by changing the research method. Report the actual limitation before proposing a supported alternative.
3. Resolve selection by its owner:
   - **Records:** retain the actual `objectId` and exact requested Record IDs, or the explicitly requested collection selection. Use `record_manage` action `select`; do not add a `listId` or create a List. Independent Record edits and Enrich require explicit Records collection access.
   - **Lists:** retain `listId`, its exact active-member selection and this List's saved binding. Read `list_query` for `recordDatabaseId`, `entryDatabaseId` and current member IDs. List-owned fields use `entryDatabaseId` and membership IDs; shared profile fields use `recordDatabaseId` and canonical Record IDs with the same `listId`. Native manual Enrich updates those members' shared basic data visible across Lists. A List grant does not authorize generic Record writes, schema edits, unrelated Records or collection-wide runs. Record and List bindings are separate; do not substitute one for the other.
   - **Sheets:** retain the actual Sheet, requested rows or supported Sheet scope and saved column binding. Do not reinterpret Record IDs as Sheet row IDs.
4. Inspect the live schema and current authority before execution. If the deployed server lacks the native List route for shared fields with `listId`, report the release gap; do not substitute independent Records access or research plus manual writes. For Records/Sheets pass the returned selection token unchanged to `enrichment_run` action `run`; for Lists pass the exact selected IDs described above. Run one exact field key at a time.
5. Automatic runs require their own request. Shared Record/profile enrichment is manual; never enable automatic new-member runs for shared profile fields. Honor native confirmation, credit bounds and current File/Project access; do not expand scope to work around a failure.
6. Queued work is not completed field data. Inspect the returned run IDs, reconcile uncertain paid outcomes before retrying, then read back the requested cells and report actual results. Preserve unrelated and populated values outside the approved refresh.

For a worked exact-List example or an uncertain result, read [exact-List example](examples/exact-list.md).

## Sheet workflows

For a provider-specific step, inspect the live `enrichment_manage` enable schema and read back the saved recipe. A single-provider contact lookup or ordered waterfall is one step. Preserve provider order and routing policy on edits. A connected Workspace key describes an available account; the run quote determines the approved funding.

For manual Sheet research, discover the hosted recipe schema. When it offers `sources`, send exactly the user's permitted tool groups in `{"kind":"public_web_research","sources":["exa","company_intel"],"outputField":"company_evidence"}`. Exa searches and reads the public web. Company intelligence looks up one domain through Deepline without competitor expansion. Selection permits optional use in any order; a row can complete without either tool. For no external calls use `input_only`. Preserve an existing automatic step unless the operator changes it. On older hosts that offer only `provider:"exa"`, only that explicit choice is available. Never broaden an unsupported selection. Bind the writable output and input columns, review the quote and funding, then verify usage from the run receipt.

1. Resolve the destination Sheet and work Project. For Listening, follow the Engagers route to the collected people’s Sheet. Read its schema, saved view filters and `enrichment_query` action `workflow` for step IDs, inputs, outputs and conditions.
2. Preview `enrichment_query` action `templates` for that Sheet. The Listening qualification template screens the headline, retrieves a structured LinkedIn profile, resolves the current employer, researches company evidence and scores ICP. Inspect each proposed step. Use `enrichment_manage` action `apply_template` for requested setup and read back the graph. Created steps are manual. Existing or skipped steps have individual reasons.
3. To repair a legacy step, reuse its field key if views or downstream conditions depend on it. Set explicit `inputFields` and `runCondition` with `enrichment_manage` action `enable`. Preserve its instruction and trigger unless the requested change affects them. A LinkedIn profile recipe can keep work history and current positions in one object and map supported outputs to compatible fields. If the template reports a missing Workspace ICP, use agreed criteria for this Sheet when configuring custom steps, or ask for the intended rubric. Verify the replacement before disabling an obsolete writer or removing a requested output field.
4. For a requested batch, use `enrichment_run` action `workflow` with the actual Sheet, a request ID and one selection: exact row IDs or pending rows. Cap a sample with `sampleSize` and select step IDs when needed. Follow the returned credit quote and confirmation for that selection. The run follows its configured steps. An Audience link step may save verified identities and linked current roles before ICP. The Worksheet retains the score.
5. Read `workflow_query` action `sheet_runs` for history, then `workflow_query` action `sheet_run` with its returned `runId` for recorded outcomes. Use `issueStepId` for one step's failed or skipped cells, or `entryIds` for exact rows; do not combine them. Follow `nextCursor` while the response is truncated. These reads do not advance execution. Verify written cells, skips and errors before reporting completion.
6. For a requested run control, use `enrichment_run` action `workflow_control`, carrying the work Project, an operation ID and `input` with that same `runId` and the requested action. Read the run afterward to verify the resulting state. Preserve the original selection and credit authority; a new selection or changed quote needs its own confirmation.

| Action | When to use it |
| --- | --- |
| `pause` | Suspend admission of more work. Already-started work can still finish. |
| `resume` | Resume a paused run after resolving any reported blocker. |
| `stop` | Stop admitting remaining work. Already-started work can still finish; saved results are not undone. |
| `continue` | Release the remaining rows of a run waiting after its sample. This is different from resuming a paused run or starting a new run. |

For example, when the user requests a five-row sample of a larger selected batch, set `sampleSize` to 5, confirm its live quote, inspect the sample with `workflow_query` action `sheet_run`, and use `continue` only when the user asks to process the remaining selection. Do not start a second full run merely to continue the sample.


For contact steps, inspect the saved recipe and live schema. A profile lookup can feed separate work email and phone steps when each has the required identity inputs. Keep their providers and outputs independent. An ordered waterfall tries eligible providers in the configured order. A waterfall containing one provider keeps its saved mode. For adaptive routing, preserve the saved routing policy and provider list when editing unrelated settings; the list is the fallback order. Read the actual attempt records before saying a provider ran. When the live `enrichment_manage` action `enable` advertises a name-only edit using `stepName`, send the field identifiers and the requested display name alone. Use `null` only for a requested reset supported by that schema. Read the saved name back; preserve the field key, bindings and enabled state. If the live schema lacks this option, report that limitation.

### Link Audience records during a Listening Worksheet run

Inspect the target Sheet's workflow and the live templates. When available,
use `listening_audience` as the default Listening Worksheet workflow template
for headline screening, LinkedIn profile
completion, Audience linking, and profile-only ICP. Existing Sheets can
configure an `audience_link` recipe on an object output column with the saved
LinkedIn Profile as input. If the live recipe advertises `personField`, map
Linked Person to a Sheet Record reference column targeting workspace People.
If it advertises `companiesField`, map Linked Companies to a separate writable
Object column. Keep Current Roles as the primary object output for the same
Audience step and make the following ICP step depend on it.

Run it through `enrichment_run` action `workflow` with Sheet, People and
Companies write access. Follow the exact selection and quote. A configured link
step writes People and Companies with paired current roles and costs zero
credits. The headline, profile, and scoring steps retain their own charges.
Read back the Sheet values. Check that Linked Person opens the People record,
Linked Companies contains distinct Company references, and Current Roles pairs
each job title with its employer name. Older recipes may expose fewer output
columns, and may label Current Roles as Current Companies.

### Save staged LinkedIn profiles to Records

When the user explicitly asks to save staged profiles, resolve the canonical
People collection and inspect the live `record_manage` action `create`.
If its source supports `profileField`, provide the selected work `projectId`,
the People `objectId`, and `source: { tableId, rowIds, profileField }`.
Use the exact LinkedIn Profile output field key and batches of up to 100 known
Sheet row IDs. This requires access to the Sheet and write access to both
People and Companies.

The server preserves the source row, resolves each Person, and stores the
title and Company pair for each current role. A Company without sufficient
identity stays unlinked. Report saved and skipped rows and unresolved roles
from the result. No Enrich call, ICP verdict or List membership is required
for this save. For requested segmentation, use the saved People IDs in a
separate List operation. If the live schema lacks `profileField`, report that
multiple-employer saving is unavailable in that deployment.
