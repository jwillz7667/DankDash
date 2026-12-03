import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ImageUploadTicket } from '../../lib/api/image-uploads.js';
import { ImageUploadField } from './image-upload-field.js';

const TICKET: ImageUploadTicket = {
  uploadUrl: 'https://r2.example/put',
  method: 'PUT',
  headers: { 'Content-Type': 'image/jpeg' },
  objectKey: 'dispensaries/d1/products/new.jpg',
  expiresAt: '2026-06-29T00:00:00.000Z',
};

function renderField(
  overrides: {
    imageKeys?: readonly string[];
    onChange?: (next: readonly string[]) => void;
    requestUpload?: () => Promise<ImageUploadTicket>;
    uploadToStorage?: () => Promise<string>;
  } = {},
) {
  const onChange = overrides.onChange ?? vi.fn();
  const requestUpload = overrides.requestUpload ?? vi.fn(async () => TICKET);
  const uploadToStorage = overrides.uploadToStorage ?? vi.fn(async () => TICKET.objectKey);
  render(
    <ImageUploadField
      label="Photos"
      imageKeys={overrides.imageKeys ?? []}
      onChange={onChange}
      requestUpload={requestUpload as never}
      uploadToStorage={uploadToStorage as never}
      testIdPrefix="photos"
    />,
  );
  return { onChange, requestUpload, uploadToStorage };
}

describe('ImageUploadField', () => {
  it('presigns, uploads, and appends the returned key', async () => {
    const { onChange, requestUpload, uploadToStorage } = renderField();
    const file = new File(['x'], 'a.jpg', { type: 'image/jpeg' });

    fireEvent.change(screen.getByTestId('photos-file-input'), { target: { files: [file] } });

    await waitFor(() => {
      expect(requestUpload).toHaveBeenCalledWith('image/jpeg', file.size);
    });
    expect(uploadToStorage).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith([TICKET.objectKey]);
  });

  it('rejects a non-image file without uploading', async () => {
    const requestUpload = vi.fn(async () => TICKET);
    renderField({ requestUpload });
    const file = new File(['x'], 'a.pdf', { type: 'application/pdf' });

    fireEvent.change(screen.getByTestId('photos-file-input'), { target: { files: [file] } });

    expect(await screen.findByTestId('photos-error')).toHaveTextContent(/JPEG, PNG, or WebP/i);
    expect(requestUpload).not.toHaveBeenCalled();
  });

  it('removes a key from the set', () => {
    const onChange = vi.fn();
    renderField({ imageKeys: ['dispensaries/d1/products/a.jpg'], onChange });

    fireEvent.click(screen.getByLabelText('Remove image dispensaries/d1/products/a.jpg'));

    expect(onChange).toHaveBeenCalledWith([]);
  });
});
