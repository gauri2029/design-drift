import { authHeader } from './auth'

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8000'

export interface HealthResponse {
  status: string
  service: string
}

export async function fetchHealth(): Promise<HealthResponse> {
  const response = await fetch(`${API_BASE_URL}/api/v1/health`, { headers: authHeader() })

  if (!response.ok) {
    throw new Error(`Health check failed with status ${response.status}`)
  }

  return (await response.json()) as HealthResponse
}

export interface FigmaBoundingBox {
  x: number
  y: number
  width: number
  height: number
}

// Mirrors app/integrations/figma/types.py:FigmaNode. Only the fields the
// preview panel renders are declared here - the backend's model carries
// more (fills, strokes, text style, ...) for later phases.
export interface FigmaNode {
  id: string
  name: string
  type: string
  visible: boolean
  absoluteBoundingBox: FigmaBoundingBox | null
  layoutMode: string | null
  children: FigmaNode[]
}

// Mirrors app/schemas/project.py:ProjectRead. Note the casing split: the
// outer schema is plain (snake_case) Pydantic, but `figma_data` nests a
// FigmaNode, which serializes camelCase via its alias generator.
export interface Project {
  id: string
  name: string
  figma_file_key: string
  figma_node_id: string
  target_url: string
  target_selector: string | null
  source_path: string | null
  github_repo_full_name: string | null
  github_branch: string | null
  figma_data: FigmaNode | null
  figma_screenshot_key: string | null
  figma_fetched_at: string | null
  created_at: string
  updated_at: string
}

export interface ProjectCreateInput {
  name: string
  figma_file_key: string
  figma_node_id: string
  target_url: string
  github_repo_full_name?: string
  github_branch?: string
  target_selector?: string
  source_path?: string
}

export async function fetchProjects(): Promise<Project[]> {
  const response = await fetch(`${API_BASE_URL}/api/v1/projects`, { headers: authHeader() })

  if (!response.ok) {
    throw new Error(`Failed to list projects (${response.status})`)
  }

  return (await response.json()) as Project[]
}

export async function createProject(input: ProjectCreateInput): Promise<Project> {
  const response = await fetch(`${API_BASE_URL}/api/v1/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader() },
    body: JSON.stringify(input),
  })

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Failed to create project (${response.status})`)
  }

  return (await response.json()) as Project
}

export function projectScreenshotUrl(projectId: string): string {
  return `${API_BASE_URL}/api/v1/projects/${projectId}/figma/screenshot`
}

export interface ImageDimensions {
  width: number
  height: number
}

// Mirrors app/integrations/imaging/types.py:ComparisonResult. A raw pixel
// mismatch percentage from deterministic image diffing - NOT an AI-judged
// design fidelity score. Categorized findings/severity require visual
// reasoning, which is a later phase.
export interface ComparisonResult {
  expected_dimensions: ImageDimensions
  actual_dimensions: ImageDimensions
  dimensions_match: boolean
  compared_dimensions: ImageDimensions
  mismatched_pixels: number
  total_pixels: number
  mismatch_percentage: number
}

// Mirrors app/integrations/playwright/breakpoints.py:STANDARD_BREAKPOINTS.
// Kept separate from MATCH_FIGMA_BREAKPOINT: "run all breakpoints" only
// iterates this set, same as create_scans_at_all_breakpoints on the backend.
export const STANDARD_BREAKPOINTS = ['mobile', 'tablet', 'desktop'] as const
export type Breakpoint = (typeof STANDARD_BREAKPOINTS)[number]

// Mirrors app/integrations/playwright/breakpoints.py:MATCH_FIGMA_BREAKPOINT.
// The recommended/default fidelity scan mode: viewport width tracks the
// Figma frame's own width instead of a fixed preset.
export const MATCH_FIGMA_BREAKPOINT = 'match_figma' as const
export type ScanMode = Breakpoint | typeof MATCH_FIGMA_BREAKPOINT

// Mirrors app/integrations/axe/types.py. Deterministic axe-core output - // no AI interpretation applied yet.
export interface AxeNode {
  target: string[]
  html: string | null
  failureSummary: string | null
}

export interface AxeViolation {
  id: string
  impact: string | null
  description: string
  help: string
  helpUrl: string
  tags: string[]
  nodes: AxeNode[]
}

export interface AccessibilityReport {
  violations: AxeViolation[]
  violation_count: number
}

// Mirrors app/schemas/scan.py:ScanRead.
export interface Scan {
  id: string
  project_id: string
  viewport_width: number
  viewport_height: number
  breakpoint: ScanMode | null
  production_screenshot_key: string
  diff_image_key: string
  comparison_result: ComparisonResult
  accessibility_report: AccessibilityReport
  created_at: string
}

export async function fetchScans(projectId: string): Promise<Scan[]> {
  const response = await fetch(`${API_BASE_URL}/api/v1/projects/${projectId}/scans`, { headers: authHeader() })

  if (!response.ok) {
    throw new Error(`Failed to list scans (${response.status})`)
  }

  return (await response.json()) as Scan[]
}

export async function createScan(projectId: string, breakpoint?: ScanMode): Promise<Scan> {
  const response = await fetch(`${API_BASE_URL}/api/v1/projects/${projectId}/scans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader() },
    body: JSON.stringify(breakpoint ? { breakpoint } : {}),
  })

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Failed to run scan (${response.status})`)
  }

  return (await response.json()) as Scan
}

export async function createScansAtAllBreakpoints(projectId: string): Promise<Scan[]> {
  const response = await fetch(`${API_BASE_URL}/api/v1/projects/${projectId}/scans/breakpoints`, {
    method: 'POST',
    headers: authHeader(),
  })

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Failed to run breakpoint scans (${response.status})`)
  }

  return (await response.json()) as Scan[]
}

export function scanProductionUrl(projectId: string, scanId: string): string {
  return `${API_BASE_URL}/api/v1/projects/${projectId}/scans/${scanId}/production`
}

// Mirrors app/integrations/llm/types.py. Produced by one multimodal Claude
// call - a judgment layer on top of the deterministic comparison_result
// and accessibility_report above, not a replacement for either.
export type FindingCategory =
  | 'layout'
  | 'spacing'
  | 'typography'
  | 'color'
  | 'responsive'
  | 'accessibility'
  | 'component_structure'
  | 'other'

export type FindingSeverity = 'critical' | 'major' | 'minor' | 'cosmetic'

export interface DesignFinding {
  category: FindingCategory
  severity: FindingSeverity
  title: string
  description: string
  evidence: string
  likely_area: string | null
}

export interface VisualReviewResult {
  material_drift_detected: boolean
  summary: string
  findings: DesignFinding[]
}

// Mirrors app/schemas/review.py:ReviewRead.
export interface Review {
  id: string
  scan_id: string
  model: string
  result: VisualReviewResult
  created_at: string
}

export async function fetchReviews(projectId: string, scanId: string): Promise<Review[]> {
  const response = await fetch(
    `${API_BASE_URL}/api/v1/projects/${projectId}/scans/${scanId}/reviews`,
    { headers: authHeader() },
  )

  if (!response.ok) {
    throw new Error(`Failed to list reviews (${response.status})`)
  }

  return (await response.json()) as Review[]
}

export async function createReview(projectId: string, scanId: string): Promise<Review> {
  const response = await fetch(
    `${API_BASE_URL}/api/v1/projects/${projectId}/scans/${scanId}/reviews`,
    { method: 'POST', headers: authHeader() },
  )

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Failed to run AI review (${response.status})`)
  }

  return (await response.json()) as Review
}

export function scanDiffUrl(projectId: string, scanId: string): string {
  return `${API_BASE_URL}/api/v1/projects/${projectId}/scans/${scanId}/diff`
}

// --- Design QA workflow (LangGraph) --------------------------------------
//
// Mirrors app/schemas/design_analysis.py:DesignAnalysisRead - one run of the
// multi-agent graph (app/graph/workflow.py). Project-scoped, not
// scan-scoped: the graph does its own production capture rather than
// reusing a Scan, so this lives alongside Scan rather than inside it.

// Mirrors app/agents/types.py:DesignAnalysisResult - the Figma side alone.
export interface DesignComponent {
  name: string
  role: string
  notable_styling: string
}

export interface DesignAnalysisResult {
  layout_summary: string
  design_intent: string
  key_components: DesignComponent[]
  implementation_risks: string[]
}

export type AccessibilityPriority = 'high' | 'medium' | 'low'

export interface AccessibilityIssue {
  violation_id: string
  user_impact: string
  priority: AccessibilityPriority
}

export interface AccessibilityInterpretation {
  summary: string
  most_important_issues: AccessibilityIssue[]
}

// Every agent's findings merged onto one scale - see
// app/agents/aggregate_findings.py. `original_severity` keeps the producing
// agent's own word, since normalizing onto `priority` is lossy.
export type FindingSource = 'visual_comparison' | 'accessibility'
export type FindingPriority = 'high' | 'medium' | 'low'

export interface AggregatedFinding {
  source: FindingSource
  priority: FindingPriority
  original_severity: string
  title: string
  detail: string
  likely_area: string | null
}

export interface AggregatedFindings {
  problems_found: boolean
  findings: AggregatedFinding[]
}

export type LocationConfidence = 'high' | 'medium' | 'low'

export interface SourceLocation {
  file_path: string
  line_start: number
  line_end: number
  code_evidence: string
}

export interface FindingLocation {
  finding_title: string
  no_match: boolean
  location: SourceLocation | null
  explanation: string
  confidence: LocationConfidence
}

export interface CodeAnalysisResult {
  summary: string
  locations: FindingLocation[]
}

export interface DesignAnalysis {
  id: string
  project_id: string
  model: string
  result: DesignAnalysisResult
  production_screenshot_key: string | null
  // The URL that capture was taken from, fixed at run time. Project
  // target_url is editable, so this is the only reliable record of what a
  // stored run actually looked at.
  target_url: string | null
  comparison_result: ComparisonResult | null
  diff_image_key: string | null
  visual_comparison: VisualReviewResult | null
  accessibility_report: AccessibilityReport | null
  accessibility_interpretation: AccessibilityInterpretation | null
  aggregated_findings: AggregatedFindings | null
  // Null when the workflow's `problems found?` fork skipped Code Analysis - // no problems, or the project has no source checkout configured.
  code_analysis: CodeAnalysisResult | null
  // Proposed patches only - never applied. Null when nothing was located
  // to patch.
  fix_proposal: FixResult | null
  // Null until a human reviews the proposals - the pause in
  // docs/architecture.md's workflow. This is the one field on a run
  // written by a person rather than by an agent.
  fix_review: FixReview | null
  // Null until the approved patches are written to the checkout.
  fix_application: FixApplication | null
  // Null until the applied patches are verified - a second graph run
  // against the rebuilt page.
  verification: VerificationResult | null
  verification_screenshot_key: string | null
  verification_target_url: string | null
  verification_diff_image_key: string | null
  // The draft PR opened from the approved patches, once one has been.
  pull_request?: PullRequestRecord | null
  created_at: string
}

// Mirrors app/schemas/pull_request.py.
export interface PullRequestFile {
  finding_title: string
  file_path: string
  reason: string | null
}

export interface PullRequestRecord {
  url: string
  number: number
  branch: string
  base: string
  opened_at: string
  included: PullRequestFile[]
  skipped: PullRequestFile[]
}

/** Open the run's approved patches as a draft PR. Idempotent server-side:
 * a second call returns the PR already opened rather than another. */
export async function openDesignAnalysisPullRequest(
  projectId: string,
  analysisId: string,
): Promise<DesignAnalysis> {
  const response = await fetch(
    `${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis/${analysisId}/pull-request`,
    { method: 'POST', headers: authHeader() },
  )

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Couldn’t open the pull request (${response.status})`)
  }

  return (await response.json()) as DesignAnalysis
}

export async function fetchDesignAnalyses(projectId: string): Promise<DesignAnalysis[]> {
  const response = await fetch(`${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis`, { headers: authHeader() })

  if (!response.ok) {
    throw new Error(`Failed to list design analyses (${response.status})`)
  }

  return (await response.json()) as DesignAnalysis[]
}

export function designAnalysisProductionUrl(projectId: string, analysisId: string): string {
  return `${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis/${analysisId}/production`
}

export function designAnalysisDiffUrl(projectId: string, analysisId: string): string {
  return `${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis/${analysisId}/diff`
}

export type FixConfidence = 'high' | 'medium' | 'low'

export interface Patch {
  file_path: string
  line_start: number
  line_end: number
  original_code: string
  replacement_code: string
}

// Mirrors app/agents/types.py:VerifiedFix. `original_code_found` is ours,
// not the model's: whether the code a patch claims to replace is really in
// the file is checked in Python (see app/agents/fix.py). A false here means
// the patch reads plausibly but doesn't apply.
export interface VerifiedFix {
  finding_title: string
  no_fix: boolean
  patch: Patch | null
  explanation: string
  confidence: FixConfidence
  original_code_found: boolean
}

export interface FixResult {
  summary: string
  fixes: VerifiedFix[]
}

// Mirrors app/schemas/fix_review.py. A decision is recorded, not acted on:
// nothing in the backend writes to a checkout (docs/principles.md #5), so
// approving means a human signed off on the patch, not that it was applied.
export type FixDecision = 'approved' | 'rejected'

export interface FixDecisionItem {
  finding_title: string
  decision: FixDecision
  note?: string | null
}

export interface FixReview {
  decisions: FixDecisionItem[]
  reviewed_at: string
}

export async function reviewDesignAnalysisFixes(
  projectId: string,
  analysisId: string,
  decisions: FixDecisionItem[],
): Promise<DesignAnalysis> {
  const response = await fetch(
    `${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis/${analysisId}/fix-review`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeader() },
      body: JSON.stringify({ decisions }),
    },
  )

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Failed to save the review (${response.status})`)
  }

  return (await response.json()) as DesignAnalysis
}

// Mirrors app/schemas/fix_application.py. Separate from FixReview because
// a patch can be approved and still not applied - the file may have
// changed in between, and that's the case worth seeing.
export interface AppliedFix {
  finding_title: string
  file_path: string
  applied: boolean
  reason: string | null
  // Where the file's pre-patch contents were kept, relative to the
  // checkout. A configured source folder isn't a git clone, so this is the
  // only way to undo an apply.
  backup_path: string | null
}

export interface FixApplication {
  applied_at: string
  fixes: AppliedFix[]
}

export async function applyDesignAnalysisFixes(
  projectId: string,
  analysisId: string,
): Promise<DesignAnalysis> {
  const response = await fetch(
    `${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis/${analysisId}/apply`,
    { method: 'POST', headers: authHeader() },
  )

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Failed to apply the approved patches (${response.status})`)
  }

  return (await response.json()) as DesignAnalysis
}

// Mirrors app/agents/types.py:VerificationResult. Everything below
// `regressions` is deterministic and ours - the measurements the verdicts
// have to be read against, not the model's own claims.
export type VerificationVerdict = 'resolved' | 'unresolved' | 'unclear'

export interface FindingVerification {
  finding_title: string
  verdict: VerificationVerdict
  explanation: string
}

export interface AccessibilityDelta {
  resolved_rule_ids: string[]
  remaining_rule_ids: string[]
  new_rule_ids: string[]
}

export interface VerificationResult {
  summary: string
  findings: FindingVerification[]
  regressions: string[]
  accessibility_delta: AccessibilityDelta
  mismatch_percentage_before: number
  mismatch_percentage_after: number
  // False when the re-captured page was byte-identical to the original - // usually a deployed target that hasn't been rebuilt, which is a very
  // different thing from a fix that didn't work.
  production_changed: boolean
}

export async function verifyDesignAnalysis(
  projectId: string,
  analysisId: string,
  targetUrl?: string,
): Promise<DesignAnalysis> {
  const response = await fetch(
    `${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis/${analysisId}/verify`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeader() },
      body: JSON.stringify({ target_url: targetUrl || null }),
    },
  )

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Failed to verify the applied fixes (${response.status})`)
  }

  return (await response.json()) as DesignAnalysis
}

export function verificationProductionUrl(projectId: string, analysisId: string): string {
  return `${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis/${analysisId}/verification-production`
}

export function verificationDiffUrl(projectId: string, analysisId: string): string {
  return `${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis/${analysisId}/verification-diff`
}

export interface WorkflowProgress {
  node: string
  label: string
}

/** Run the workflow, reporting each agent as it finishes.
 *
 * Reads the response body incrementally rather than using EventSource,
 * which is GET-only - and this starts work, so it has to be a POST.
 *
 * Failures arrive as an `error` event rather than a status code: by the
 * time a node fails the response has already begun, so 200 was sent long
 * ago (see the backend's stream endpoint).
 */
export async function streamDesignAnalysis(
  projectId: string,
  onProgress: (progress: WorkflowProgress) => void,
): Promise<DesignAnalysis> {
  const response = await fetch(
    `${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis/stream`,
    { method: 'POST', headers: authHeader() },
  )

  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Failed to run the Design QA workflow (${response.status})`)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let analysis: DesignAnalysis | null = null

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    // An SSE frame ends with a blank line; anything after the last one is
    // a partial frame still arriving, so it stays in the buffer.
    const frames = buffer.split('\n\n')
    buffer = frames.pop() ?? ''

    for (const frame of frames) {
      const event = parseFrame(frame)
      if (!event) continue
      if (event.name === 'node') {
        onProgress(JSON.parse(event.data) as WorkflowProgress)
      } else if (event.name === 'complete') {
        analysis = JSON.parse(event.data) as DesignAnalysis
      } else if (event.name === 'error') {
        throw new Error((JSON.parse(event.data) as { detail: string }).detail)
      }
    }
  }

  if (!analysis) {
    throw new Error('The workflow ended without producing a result')
  }
  return analysis
}

function parseFrame(frame: string): { name: string; data: string } | null {
  let name = ''
  let data = ''
  for (const line of frame.split('\n')) {
    if (line.startsWith('event: ')) name = line.slice(7)
    else if (line.startsWith('data: ')) data = line.slice(6)
  }
  return name && data ? { name, data } : null
}


/** Download this run's applied changes as a `git apply`-able patch.
 *
 * The only way an approved change reaches a repository: Design Drift never
 * pushes, commits or opens a pull request, so the user applies it
 * themselves.
 */
export async function downloadAnalysisPatch(
  projectId: string,
  analysisId: string,
): Promise<void> {
  const response = await fetch(
    `${API_BASE_URL}/api/v1/projects/${projectId}/design-analysis/${analysisId}/patch`,
    { headers: authHeader() },
  )
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Could not build a patch (${response.status})`)
  }

  // A blob URL rather than pointing a link at the endpoint, because the
  // request needs an Authorization header.
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = `design-drift-${analysisId}.patch`
  link.click()
  URL.revokeObjectURL(url)
}


/** Delete a project and everything it produced. Irreversible. */
export async function deleteProject(projectId: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/v1/projects/${projectId}`, {
    method: 'DELETE',
    headers: authHeader(),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail ?? `Could not delete that project (${response.status})`)
  }
}


// --- Public demo ---------------------------------------------------------
//
// Mirrors app/api/v1/demo.py:DemoStatus. The one unauthenticated endpoint
// besides health/login/signup.

export interface DemoStatus {
  enabled: boolean
  seeded: boolean
  user_name: string | null
}

/** Whether this deployment is serving the read-only public showcase.
 *
 * Asked once on load. When it comes back enabled and the visitor has no
 * token, the UI says plainly that the results on screen are stored output
 * from real agent runs and that executing the agents is disabled here -
 * rather than letting someone click "Run check" and discover it from a 403
 * (docs/principles.md #2: no pretending about what the AI is doing).
 *
 * A failure is not an error worth showing: the honest fallback is "this is
 * not a demo", which is what every private deployment and local checkout
 * is anyway.
 */
export async function fetchDemoStatus(): Promise<DemoStatus> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/v1/demo/status`)
    if (!response.ok) return { enabled: false, seeded: false, user_name: null }
    return (await response.json()) as DemoStatus
  } catch {
    return { enabled: false, seeded: false, user_name: null }
  }
}
