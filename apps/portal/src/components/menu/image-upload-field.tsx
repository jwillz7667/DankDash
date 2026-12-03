'use client';

/**
 * Reusable image gallery + uploader for the Menu item editor. Both the product
 * photos and the per-listing override photos use it, so the presign →
 * direct-to-R2 → append-key flow lives in one place instead of the two
 * near-identical copies the old product editor and listing override panel each
 * carried.
 *
 * Uploaded bytes go straight to R2 from the browser on file-select; the
 * returned object key is appended to `imageKeys` in the caller's form state and
 * only persisted (via the product/listing PATCH) when the editor saves — so a
 * cancel writes nothing to the database (matching the previous product-editor
 * behaviour). Removal is form-state only for the same reason.
 */
import { ImagePlus, Loader2, Trash2 } from 'lucide-react';
import { useCallback, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import {
  isUploadableImageType,
  MAX_UPLOADABLE_IMAGE_BYTES,
  uploadImageToStorage,
  type ImageUploadTicket,
  type UploadableImageType,
} from '../../lib/api/image-uploads.js';
import { listingImageUrl } from '../../lib/listings/images.js';
import { Button } from '../ui/button.js';
import { Label } from '../ui/label.js';

const MAX_IMAGE_BYTES = MAX_UPLOADABLE_IMAGE_BYTES;
const DEFAULT_MAX_IMAGES = 10;
const ACCEPT_ATTR = 'image/jpeg,image/png,image/webp';

export interface ImageUploadFieldProps {
  readonly label: string;
  readonly helpText?: string;
  readonly imageKeys: readonly string[];
  readonly onChange: (next: readonly string[]) => void;
  readonly requestUpload: (
    contentType: UploadableImageType,
    contentLength: number,
  ) => Promise<ImageUploadTicket>;
  readonly imageBaseUrl?: string;
  readonly disabled?: boolean;
  readonly max?: number;
  /** Stable prefix for the file input + gallery test ids. */
  readonly testIdPrefix: string;
  /** Test seam — the direct-to-storage uploader (defaults to the real one). */
  readonly uploadToStorage?: typeof uploadImageToStorage;
}

export function ImageUploadField({
  label,
  helpText,
  imageKeys,
  onChange,
  requestUpload,
  imageBaseUrl,
  disabled = false,
  max = DEFAULT_MAX_IMAGES,
  testIdPrefix,
  uploadToStorage,
}: ImageUploadFieldProps): ReactNode {
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const atLimit = imageKeys.length >= max;

  const handleFileSelected = useCallback(
    async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
      const file = event.target.files?.[0];
      // Reset so re-selecting the same file fires `change` again.
      event.target.value = '';
      if (file === undefined) return;
      if (!isUploadableImageType(file.type)) {
        setError('Use a JPEG, PNG, or WebP image.');
        return;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        setError('Image must be 5 MB or smaller.');
        return;
      }
      if (imageKeys.length >= max) {
        setError(`You can add at most ${max} images.`);
        return;
      }
      setUploading(true);
      setError(null);
      try {
        const ticket = await requestUpload(file.type, file.size);
        const upload = uploadToStorage ?? uploadImageToStorage;
        const key = await upload(ticket, file);
        onChange([...imageKeys, key]);
      } catch (err) {
        setError(extractMessage(err, "Couldn't upload that image. Try again."));
      } finally {
        setUploading(false);
      }
    },
    [imageKeys, max, onChange, requestUpload, uploadToStorage],
  );

  const removeKey = useCallback(
    (key: string): void => {
      onChange(imageKeys.filter((k) => k !== key));
    },
    [imageKeys, onChange],
  );

  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      {helpText !== undefined ? <p className="text-xs text-muted">{helpText}</p> : null}

      {imageKeys.length > 0 ? (
        <ul className="grid grid-cols-3 gap-2" data-testid={`${testIdPrefix}-gallery`}>
          {imageKeys.map((key) => {
            const url = listingImageUrl(key, imageBaseUrl);
            return (
              <li
                key={key}
                className="group relative aspect-square overflow-hidden rounded-lg border border-outline bg-surface-subtle"
              >
                {url !== null ? (
                  <img src={url} alt="" className="h-full w-full object-cover" loading="lazy" />
                ) : (
                  <span className="flex h-full items-center justify-center break-all p-1 text-2xs text-muted">
                    {key.split('/').pop()}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => {
                    removeKey(key);
                  }}
                  disabled={disabled || uploading}
                  aria-label={`Remove image ${key}`}
                  className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-full bg-surface-inverse/70 text-on-primary disabled:opacity-50"
                >
                  <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPT_ATTR}
        className="sr-only"
        data-testid={`${testIdPrefix}-file-input`}
        onChange={(e) => {
          void handleFileSelected(e);
        }}
      />
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={disabled || uploading || atLimit}
        onClick={() => fileInputRef.current?.click()}
        data-testid={`${testIdPrefix}-upload`}
      >
        {uploading ? (
          <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
        ) : (
          <ImagePlus aria-hidden="true" className="h-4 w-4" />
        )}
        {uploading ? 'Uploading…' : 'Upload photo'}
      </Button>
      {atLimit ? <p className="text-xs text-muted">Image limit reached ({max}).</p> : null}
      {error !== null ? (
        <p role="alert" className="text-xs text-danger" data-testid={`${testIdPrefix}-error`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

function extractMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return fallback;
}
