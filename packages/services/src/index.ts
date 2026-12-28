export { type ServiceDeps, type Queue } from "./deps.js";
export {
  resolveAuthorizationScope,
  resolveAuthorizationScopeWithAge,
  type ScopeResolverDeps,
} from "./authz.js";
export {
  AccessGroupForbiddenError,
  GenerationNotConfiguredError,
  LabelAdminForbiddenError,
  PermissionEnforcementForbiddenError,
  PermissionEnforcementUnavailableError,
  ProtectedTermsForbiddenError,
} from "./errors.js";
export { searchDocuments, type SearchInput } from "./search.js";
export { type AuditCaller } from "./audit.js";
export {
  askQuestion,
  askQuestionStream,
  EMPTY_ANSWER,
  NO_NEIGHBOR_EXPANSION,
  type AskOptions,
  type NeighborExpansion,
  type AskInput,
  type AskResult,
  type AskStreamEvent,
  type CitationWarning,
} from "./ask.js";
export { isRefusal } from "./refusal.js";
export {
  resolveSystemPrompt,
  getConsumerPrompt,
  previewConsumerPrompt,
  putConsumerPrompt,
  deleteConsumerPrompt,
  GENERATION_SYSTEM,
  type ResolvedSystemPrompt,
  type ConsumerPromptUpload,
  type ConsumerPromptView,
  type PreviewResult,
  type PutResult,
  type DeleteResult,
} from "./consumer-prompts.js";
export {
  getSourcePrompt,
  previewSourcePrompt,
  putSourcePrompt,
  deleteSourcePrompt,
  type SourcePromptUpload,
  type SourcePromptView,
  type SourcePreviewResult,
  type SourcePutResult,
} from "./source-prompts.js";
export { screenPromptUpload } from "./prompt-upload-screen.js";
export {
  createSource,
  getSource,
  triggerSync,
  listPublicSources,
  purgeSource,
  setPermissionEnforcement,
  stageUpload,
  type CreateSourceInput,
  type SetPermissionEnforcementInput,
  type SetPermissionEnforcementResult,
  type StagedFile,
  type StageUploadResult,
  type TriggerSyncInput,
  type TriggerSyncResult,
} from "./sources.js";
export {
  getDocumentById,
  getDocumentDownload,
  getDocumentDownloadLink,
  type DocumentDownload,
  type DocumentDownloadLink,
} from "./documents.js";
export { NO_QUESTION_HASH } from "./download-audit.js";
export { submitAnswerFeedback, type SubmitFeedbackInput } from "./feedback.js";
export {
  listAccessGroups,
  createAccessGroup,
  getAccessGroup,
  listAccessGroupMembers,
  addAccessGroupMember,
  removeAccessGroupMember,
  listAccessGroupSources,
  grantAccessGroupSource,
  revokeAccessGroupSource,
  type NotFound,
  type Outcome,
} from "./access-groups.js";
export {
  listSensitivityLabels,
  createSensitivityLabel,
  updateSensitivityLabel,
  retireSensitivityLabel,
  getLabelPolicy,
  listLabelPolicyVersions,
  appendLabelPolicy,
  setSourceSensitivityLabel,
  type LabelView,
  type CreateLabelInput,
  type UpdateLabelOutcome,
  type PolicyView,
  type AppendPolicyInput,
  type AppendPolicyOutcome,
} from "./labels.js";
export {
  listProtectedTermLists,
  getProtectedTermListHistory,
  createProtectedTermList,
  importProtectedTerms,
  retireProtectedTermList,
  MAX_IMPORT_VARIANTS,
  type ProtectedTermListView,
  type ProtectedTermChangeView,
  type ImportProtectedTermsInput,
  type ImportProtectedTermsOutcome,
} from "./protected-terms.js";
