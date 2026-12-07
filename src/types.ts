/**
 * Yoink Type Definitions
 */
export type CaptureFormat = 'png' | 'jpeg' | 'webp';
export type SaveLocationMode = 'downloads' | 'folder' | 'ask';
export type FolderAccessState = 'ready' | 'needs_permission' | 'not_found' | 'unset' | 'unsupported';
export type CaptureMode =
  | 'visible'
  | 'full'
  | 'selection'
  | 'multisize'
  | 'alltabs'
  | 'urllist'
  | 'annotated'
  | 'upload'
  | 'element'
  | 'desktop'
  | 'media';

export type YoinkMediaCategory = 'img' | 'svg' | 'bg' | 'video' | 'og' | 'canvas';

export type YoinkMediaFormat = 'svg' | 'png' | 'jpeg' | 'webp' | 'gif' | 'avif' | 'unknown';

export interface YoinkedMediaItem {
  id: string;
  url: string;
  name: string;
  category: YoinkMediaCategory;
  format: YoinkMediaFormat;
  width: number;
  height: number;
  sourceTag: string;
  svgCode?: string;
  pageUrl?: string;
  pageTitle?: string;
}

export interface MediaFilterOptions {
  category?: 'all' | YoinkMediaCategory;
  minDimension?: number;
  searchQuery?: string;
}

export interface MediaExtractionDiagnostics {
  crossOriginFrames: number;
  taintedCanvases: number;
  protectedVideos: number;
  scanTruncated?: boolean;
  cancelled?: boolean;
  scannedElements?: number;
}

export interface CaptureSettings {
  format: CaptureFormat;
  quality: number; // 0.1 to 1.0 (for jpeg/webp)
  scrollDelayMs: number; // ms to pause per scroll step (for full page)
  hideStickyElements: boolean;
  autoDownload: boolean;
  copyToClipboard: boolean;
  filenameTemplate: string; // e.g. "omnicapture_{title}_{date}_{time}"
  captureDelaySec: number; // P1-6: countdown before visible / full page capture (0 = off)
  optimalQualityMode?: boolean; // P2-10: Master toggle for maximum quality configuration
  scaleFactor?: number; // 1, 1.5, or 2 (High-DPI / Retina capture)
  autoSliceLongPages?: boolean; // Split tall captures into anti-squish chunks on download
  maxSliceHeight?: number; // Max slice height in px (e.g. 4000)
  losslessWebp?: boolean; // Lossless encoding for WebP
  enableProof?: boolean; // Yoink Proof: Embed IPTC screenCapture + ECDSA signature + LSB pixel watermark
  proofAuthor?: string; // Creator handle / name embedded in proof manifest
  proofVisualStamp?: boolean; // Optional "Receipt Mode" provenance footer bar rendered on screenshot
  saveLocationMode?: SaveLocationMode; // 'downloads' (default), 'folder' (custom local/external drive), or 'ask'
  customSaveFolderName?: string; // Display name of selected custom folder or external drive
  captureAllWindows?: boolean; // Capture All Tabs across all open Chrome windows
}

export interface ProofIdentity {
  keyFingerprint: string; // e.g. "8F3A-9C21-B40E"
  pubRawB64Url: string; // 65-byte uncompressed P-256 public key in base64url
  publicKeyJwk: JsonWebKey;
  privateKeyJwk: JsonWebKey;
  createdAt: number;
}

export interface YoinkProofParentRef {
  kid: string; // Original capture signer key fingerprint
  sig: string; // Original capture ECDSA signature
  ph: string; // Original capture masked pixel hash
  ts: number; // Original capture timestamp
  u?: string; // Original capture declared URL origin
}

export interface YoinkProofManifest {
  v: number;
  src: string; // IPTC digitalSourceType URI (screenCapture) or '' for derivatives/imports
  alg: 'ES256';
  kid: string; // 12-char key fingerprint (e.g. 8F3A-9C21-B40E)
  pub: string; // base64url of 65-byte raw P-256 public key
  ph: string; // base64url of SHA-256 masked pixel digest
  bh?: string; // base64url of SHA-256 encoded visual bitstream digest (invariant to metadata chunks & display color profiles)
  ah?: string; // base64url of SHA-256 signed alpha digest (AUD-004; absent on legacy manifests)
  ts: number; // capture timestamp (ms)
  w: number; // width in px
  h: number; // height in px
  u: string; // source URL
  t: string; // page title
  a: string; // author / creator handle
  kind?: 'original' | 'derivative' | 'imported'; // Distinguishes original capture, edited derivative, and imported asset
  parent?: YoinkProofParentRef; // Original capture signature lineage when producing a derivative
  sig: string; // base64url of 64-byte ECDSA P-256 signature
}

export interface ProofVerificationResult {
  verified: boolean;
  status: 'authentic' | 'tampered' | 'unsigned' | 'invalid_signature';
  summary: string;
  hasContainerProof: boolean; // Signed manifest embedded in PNG/JPEG/WebP metadata
  hasPixelWatermark: boolean; // Invisible LSB watermark embedded in carrier pixels
  hasIptcScreenCapture: boolean;
  signatureValid: boolean;
  pixelsIntact: boolean;
  isOwnCapture: boolean;
  isDerivative?: boolean;
  captureKind?: 'original' | 'derivative' | 'imported' | 'unsigned';
  localKeyFingerprint?: string;
  manifest?: YoinkProofManifest;
}

/**
 * Slim history index entry persisted under `omnicapture_history`.
 *
 * AUD-017: the index never carries image payloads — full-resolution images are
 * stored only under dedicated `yoink_full_<id>` keys by the background worker,
 * and `thumbnailUrl` is a small preview (empty when generation failed, see
 * `thumbnailFailed`), never a full-resolution fallback.
 */
export interface HistoryIndexEntry {
  id: string;
  title: string;
  url: string;
  timestamp: number;
  width: number;
  height: number;
  mode: CaptureMode;
  format: CaptureFormat;
  viewport?: { width: number; height: number; dpr: number; requestedWidth: number; requestedHeight: number };
  thumbnailUrl?: string;
  /** Explicit thumbnail-generation failure: render a placeholder, never a full image (AUD-017). */
  thumbnailFailed?: boolean;
  fileSizeBytes?: number;
  ocrText?: string;
  proofKeyId?: string;
  proofSigned?: boolean;
  warning?: string;
  historySaved?: boolean;
}

/**
 * Transient capture payload: index metadata plus the full-resolution image.
 * Persisted only as the `yoink_full_<id>` blob by the background worker (the
 * single storage writer, AUD-003); never embedded in the history index.
 */
export interface CaptureAsset extends HistoryIndexEntry {
  dataUrl: string;
}

/**
 * Legacy alias for flows that carry a full capture payload (capture results,
 * annotation derivatives, imported files). Index entries are `HistoryIndexEntry`.
 */
export type HistoryItem = CaptureAsset;

/** A slim index entry optionally carrying a transient full payload (preview modal). */
export type PreviewableCapture = HistoryIndexEntry & { dataUrl?: string };

export interface BatchFailure {
  target: string;
  error: string;
}

export interface BatchCaptureResult {
  items: HistoryItem[];
  failures: BatchFailure[];
}

export interface SelectionRect {
  x: number;
  y: number;
  width: number;
  height: number;
  dpr: number;
}

export interface ResolutionConfig {
  name: string;
  width: number;
  height: number;
}

export interface BatchUrlItem {
  url: string;
  status: 'pending' | 'capturing' | 'completed' | 'failed';
  error?: string;
  dataUrl?: string;
}

export interface CaptureProgress {
  status: 'idle' | 'running' | 'completed' | 'error';
  message: string;
  percent?: number;
  currentStep?: number;
  totalSteps?: number;
}

export type AnnotationTool =
  | 'select'
  | 'arrow'
  | 'rect'
  | 'ellipse'
  | 'pen'
  | 'highlighter'
  | 'text'
  | 'blur'
  | 'blackout';

export interface AnnotationItem {
  id: string;
  tool: AnnotationTool;
  color: string;
  strokeWidth: number;
  startX?: number;
  startY?: number;
  endX?: number;
  endY?: number;
  points?: { x: number; y: number }[];
  text?: string;
  fontSize?: number;
  fill?: boolean;
}

export interface BatchIssue { target: string; reason: string; tabId?: number }
export interface BatchOutcome { failures: BatchIssue[]; skipped: BatchIssue[]; captured?: BatchIssue[] }
export interface BatchReport { count: number; captured: BatchIssue[]; skipped: BatchIssue[]; failures: BatchFailure[] }
