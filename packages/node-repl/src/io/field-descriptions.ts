/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/** Shared schema text for the two fields every stateful tool call needs. */
export const SESSION_HANDLE_DESCRIPTION =
  'Pass the v1. handle from a js reply or session_list, or the handle returned by session_open or session_resume.';

export const REQUEST_ID_DESCRIPTION =
  'Unique ID for this call: a UUIDv7, or r1.<retry timestamp ms>.<32 lowercase hex> using the retry timestamp from io_capabilities. Reuse an ID only to retry the same call.';

/** Text for fields the server fills in when a caller omits them. */
export const OPTIONAL_SESSION_DESCRIPTION =
  'Optional. Omit it to use your default session, or pass the v1. handle shown by js or session_list.';

export const OPTIONAL_REQUEST_ID_DESCRIPTION =
  'Optional. Omit it and the server assigns one. To retry the same call, send its returned ID or provide a UUIDv7 or r1.<io_capabilities.retryTimestamp>.<32 lowercase hex> up front.';

export const REQUEST_ID_FORMAT =
  'requestId must be a UUIDv7, or r1.<milliseconds>.<32 lowercase hex digits>.';

export const START_REQUEST_ID_NEXT_STEP =
  'Omit requestId and the server assigns one, or pass a UUIDv7 or r1.<io_capabilities.retryTimestamp>.<32 lowercase hex>.';

export const LOOKUP_REQUEST_ID_NEXT_STEP =
  'Pass the requestId from the reply to the earlier call.';

/** For tools that look up or control an earlier call rather than start one. */
export const LOOKUP_REQUEST_ID_DESCRIPTION =
  'The requestId of the earlier call to look up or control: the ID you sent with it, or the one its reply reported.';

/** Reused field text. One wording per field name keeps the surface coherent. */
export const OPERATION_DESCRIPTION =
  'The operation id io_run or io_explain returned.';

export const STREAM_SELECTOR_DESCRIPTION =
  'Stream selector: which stream of the operation to address.';

export const BYTE_CURSOR_DESCRIPTION =
  'Byte cursor to continue from; omit to start at the beginning.';

export const GAP_CURSOR_DESCRIPTION =
  'Cursor for a page of dropped ranges, from the previous reply.';

export const RENDER_DESCRIPTION =
  'How to render retained output: text lines or raw bytes.';

export const DECODER_DESCRIPTION =
  'How to decode the bytes this reply returns.';

export const MAX_BYTES_DESCRIPTION =
  'Largest number of bytes this read may return.';

export const RECEIPT_DESCRIPTION =
  'Artifact receipt from an operation reply or io_artifact_list.';

export const WRITE_ID_DESCRIPTION =
  'Idempotency key for this write; repeat it to retry the same bytes once.';

export const WRITE_OFFSET_DESCRIPTION =
  'Byte position this write appends at; the previous write ends there.';

export const WRITE_DATA_DESCRIPTION =
  'The bytes to write, encoded as the encoding field says.';

export const WRITE_ENCODING_DESCRIPTION =
  'Encoding of data: utf8 text or base64.';

export const FINAL_OFFSET_DESCRIPTION =
  'Byte position after the last accepted byte of input.';

export const TOTAL_DEADLINE_DESCRIPTION =
  'New total time from admission, in milliseconds.';

export const DRAIN_ID_DESCRIPTION =
  'The drain id from drain_begin or drain_status.';

export const DRAIN_DEADLINE_DESCRIPTION =
  'Milliseconds to wait for the decision before it aborts.';

export const LEASE_ID_DESCRIPTION = 'The desktop lease id you hold.';

export const DEADLINE_MS_DESCRIPTION =
  'Deadline in milliseconds for this call.';

export const LISTENER_DESCRIPTION =
  'Listener id returned by nodeRepl.io.pipe.listen in a js cell.';

export const LIST_CLOSED_DESCRIPTION =
  'Include sessions that are already closed or expired.';

export const SESSION_LABEL_DESCRIPTION =
  'Short label to recognise this session in session_list.';

export const ENV_PATCH_DESCRIPTION =
  'Environment variables to set or clear for this session; null removes one.';

export const SESSION_CWD_DESCRIPTION =
  'Working directory for code in this session; absolute, and it must exist.';

export const JS_CODE_DESCRIPTION = 'JavaScript source to run in the session.';

export const JS_TIMEOUT_DESCRIPTION =
  'Execution timeout in milliseconds for this cell.';

export const JS_TITLE_DESCRIPTION =
  'Short label for this call, shown in diagnostics.';

export const JS_QUEUE_TIMEOUT_DESCRIPTION =
  'Milliseconds this call may wait for the session to become free.';

export const PROCESS_ROOT_PID_DESCRIPTION =
  'Show the tree rooted at this pid; omit for the whole process list.';

export const PROCESS_ROOT_CREATED_DESCRIPTION =
  'The root pid creation time, to refuse a recycled pid.';

export const PROCESS_IMAGE_DESCRIPTION =
  'Only include processes whose image name matches this.';

export const PROCESS_INCLUDE_DESCRIPTION =
  'Optional extras to read for selected nodes: image path and command line.';

export const PROCESS_MAX_NODES_DESCRIPTION =
  'Largest number of nodes this snapshot may return.';
