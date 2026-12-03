import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  CreateMenuItemInput,
  VendorListingWithProduct,
} from '../../lib/api/vendor-listings.js';
import type { ProductCategory, VendorProduct } from '../../lib/api/vendor-products.js';
import type { VendorMenuActions } from '../../lib/listings/menu-actions.js';
import { MenuItemEditor } from './menu-item-editor.js';

const CATEGORIES: readonly ProductCategory[] = [
  { id: 'cat-flower', slug: 'flower', displayName: 'Flower', parentId: null, displayOrder: 0 },
  { id: 'cat-bev', slug: 'beverage', displayName: 'Beverage', parentId: null, displayOrder: 1 },
];

function makeListing(overrides: Partial<VendorListingWithProduct> = {}): VendorListingWithProduct {
  const product: VendorListingWithProduct['product'] = {
    id: '01935f3d-0000-7000-8000-0000000000f1',
    brand: 'North Star',
    name: 'Pineapple Express',
    productType: 'flower',
    strainType: 'sativa',
    thcMgPerUnit: '875.000',
    weightGramsPerUnit: '3.500',
    imageKeys: [],
    isActive: true,
    deletedAt: null,
    ...((overrides.product ?? {}) as Partial<VendorListingWithProduct['product']>),
  };
  return {
    id: '01935f3d-0000-7000-8000-000000000030',
    dispensaryId: '01935f3d-0000-7000-8000-0000000000d1',
    productId: product.id,
    sku: 'NS-PE-3.5G',
    priceCents: 4500,
    compareAtPriceCents: null,
    quantityAvailable: 10,
    imageKeys: [],
    metrcPackageTag: null,
    lastSyncedAt: null,
    isActive: true,
    createdAt: '2026-05-18T19:00:00.000Z',
    updatedAt: '2026-05-19T19:00:00.000Z',
    ...overrides,
    product,
  };
}

function makeProduct(overrides: Partial<VendorProduct> = {}): VendorProduct {
  return {
    id: '01935f3d-0000-7000-8000-0000000000f1',
    categoryId: 'cat-flower',
    brand: 'North Star',
    name: 'Pineapple Express',
    description: 'Small batch.',
    productType: 'flower',
    strainType: 'sativa',
    thcMgPerUnit: '875.000',
    cbdMgPerUnit: '0',
    weightGramsPerUnit: '3.500',
    servingCount: null,
    thcMgPerServing: null,
    imageKeys: [],
    effectsTags: [],
    flavorTags: [],
    createdAt: '2026-05-18T19:00:00.000Z',
    updatedAt: '2026-05-19T19:00:00.000Z',
    shared: false,
    ...overrides,
  };
}

type Actions = Pick<
  VendorMenuActions,
  | 'createItem'
  | 'getProduct'
  | 'patch'
  | 'patchProduct'
  | 'requestProductImageUpload'
  | 'requestImageUpload'
>;

function makeActions(overrides: Partial<Actions> = {}): Actions {
  const ticket = {
    uploadUrl: 'https://r2',
    method: 'PUT' as const,
    headers: { 'Content-Type': 'image/jpeg' },
    objectKey: 'k',
    expiresAt: '2026-06-29T00:00:00.000Z',
  };
  return {
    createItem: overrides.createItem ?? vi.fn(async () => makeListing()),
    getProduct: overrides.getProduct ?? vi.fn(async () => makeProduct()),
    patch: overrides.patch ?? vi.fn(async () => makeListing()),
    patchProduct: overrides.patchProduct ?? vi.fn(async () => makeProduct()),
    requestProductImageUpload: overrides.requestProductImageUpload ?? vi.fn(async () => ticket),
    requestImageUpload: overrides.requestImageUpload ?? vi.fn(async () => ticket),
  };
}

describe('MenuItemEditor — create', () => {
  it('submits a combined product + listing payload', async () => {
    const createItem = vi.fn<(input: CreateMenuItemInput) => Promise<VendorListingWithProduct>>(
      async () => makeListing({ id: 'new-row' }),
    );
    const onCreated = vi.fn();
    render(
      <MenuItemEditor
        mode={{ kind: 'create' }}
        categories={CATEGORIES}
        actions={makeActions({ createItem })}
        onClose={vi.fn()}
        onCreated={onCreated}
        onSaved={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('Brand'), { target: { value: 'North Star' } });
    fireEvent.change(screen.getByLabelText('Name'), {
      target: { value: 'Pineapple Express 3.5g' },
    });
    fireEvent.change(screen.getByLabelText('THC (mg/unit)'), { target: { value: '875.000' } });
    fireEvent.change(screen.getByLabelText('Weight (g/unit)'), { target: { value: '3.500' } });
    fireEvent.change(screen.getByLabelText('SKU'), { target: { value: 'NS-PE-3.5G' } });
    fireEvent.change(screen.getByLabelText('Price'), { target: { value: '45.00' } });
    fireEvent.click(screen.getByTestId('menu-item-editor-save'));

    await waitFor(() => {
      expect(createItem).toHaveBeenCalledTimes(1);
    });
    const payload = createItem.mock.calls[0]?.[0];
    expect(payload?.product).toMatchObject({
      brand: 'North Star',
      name: 'Pineapple Express 3.5g',
      categoryId: 'cat-flower',
      productType: 'flower',
      thcMgPerUnit: '875.000',
    });
    expect(payload?.listing).toMatchObject({
      sku: 'NS-PE-3.5G',
      priceCents: 4500,
      quantityAvailable: 0,
    });
    expect(onCreated).toHaveBeenCalledOnce();
  });

  it('blocks a missing SKU without calling the API', async () => {
    const createItem = vi.fn(async () => makeListing());
    render(
      <MenuItemEditor
        mode={{ kind: 'create' }}
        categories={CATEGORIES}
        actions={makeActions({ createItem })}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Brand'), { target: { value: 'North Star' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'PE' } });
    fireEvent.change(screen.getByLabelText('THC (mg/unit)'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Weight (g/unit)'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Price'), { target: { value: '45.00' } });
    fireEvent.click(screen.getByTestId('menu-item-editor-save'));

    expect(await screen.findByTestId('menu-item-editor-error')).toHaveTextContent(
      /SKU is required/i,
    );
    expect(createItem).not.toHaveBeenCalled();
  });

  it('blocks a flower product without a weight client-side (it would escape the gram cap)', async () => {
    const createItem = vi.fn(async () => makeListing());
    render(
      <MenuItemEditor
        mode={{ kind: 'create' }}
        categories={CATEGORIES}
        actions={makeActions({ createItem })}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Brand'), { target: { value: 'North Star' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'PE' } });
    fireEvent.change(screen.getByLabelText('THC (mg/unit)'), { target: { value: '875' } });
    fireEvent.change(screen.getByLabelText('SKU'), { target: { value: 'NS-PE' } });
    fireEvent.change(screen.getByLabelText('Price'), { target: { value: '45.00' } });
    fireEvent.click(screen.getByTestId('menu-item-editor-save'));

    expect(await screen.findByTestId('menu-item-editor-error')).toHaveTextContent(
      /weight per unit must be greater than 0/i,
    );
    expect(createItem).not.toHaveBeenCalled();
  });

  it('blocks a beverage whose per-unit THC does not match serving x count', async () => {
    const createItem = vi.fn(async () => makeListing());
    render(
      <MenuItemEditor
        mode={{ kind: 'create' }}
        categories={CATEGORIES}
        actions={makeActions({ createItem })}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Brand'), { target: { value: 'Fizz Co' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Cola' } });
    fireEvent.change(screen.getByTestId('product-fields-type'), { target: { value: 'beverage' } });
    fireEvent.change(screen.getByLabelText('THC (mg/unit)'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('THC (mg/serving)'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Servings / container'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('SKU'), { target: { value: 'FZ-2' } });
    fireEvent.change(screen.getByLabelText('Price'), { target: { value: '5.00' } });
    fireEvent.click(screen.getByTestId('menu-item-editor-save'));

    expect(await screen.findByTestId('menu-item-editor-error')).toHaveTextContent(/\(20mg\)/);
    expect(createItem).not.toHaveBeenCalled();
  });

  it('blocks a beverage over the 10mg/serving cap client-side', async () => {
    const createItem = vi.fn(async () => makeListing());
    render(
      <MenuItemEditor
        mode={{ kind: 'create' }}
        categories={CATEGORIES}
        actions={makeActions({ createItem })}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Brand'), { target: { value: 'Fizz Co' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Cola' } });
    fireEvent.change(screen.getByLabelText('THC (mg/unit)'), { target: { value: '20' } });
    fireEvent.change(screen.getByTestId('product-fields-type'), { target: { value: 'beverage' } });
    fireEvent.change(screen.getByLabelText('THC (mg/serving)'), { target: { value: '25' } });
    fireEvent.change(screen.getByLabelText('SKU'), { target: { value: 'FZ-1' } });
    fireEvent.change(screen.getByLabelText('Price'), { target: { value: '5.00' } });
    fireEvent.click(screen.getByTestId('menu-item-editor-save'));

    expect(await screen.findByTestId('menu-item-editor-error')).toHaveTextContent(
      /10mg THC per serving/i,
    );
    expect(createItem).not.toHaveBeenCalled();
  });
});

describe('MenuItemEditor — edit (vendor-owned)', () => {
  it('hydrates the full product then patches product + listing on save', async () => {
    const listing = makeListing();
    const product = makeProduct({ id: listing.product.id, name: 'House Blend' });
    const getProduct = vi.fn(async () => product);
    const patch = vi.fn(async () => makeListing({ priceCents: 5000 }));
    const patchProduct = vi.fn(async () => ({ ...product, name: 'House Blend v2' }));
    const onSaved = vi.fn();

    render(
      <MenuItemEditor
        mode={{ kind: 'edit', listing }}
        categories={CATEGORIES}
        actions={makeActions({ getProduct, patch, patchProduct })}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onSaved={onSaved}
      />,
    );

    await waitFor(() => {
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('House Blend');
    });

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'House Blend v2' } });
    fireEvent.change(screen.getByLabelText('Price'), { target: { value: '50.00' } });
    fireEvent.click(screen.getByTestId('menu-item-editor-save'));

    await waitFor(() => {
      expect(patchProduct).toHaveBeenCalledWith(
        listing.productId,
        expect.objectContaining({ name: 'House Blend v2' }),
      );
    });
    expect(patch).toHaveBeenCalledWith(listing.id, expect.objectContaining({ priceCents: 5000 }));
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('saving with no changes closes without any API call', async () => {
    const listing = makeListing();
    const product = makeProduct({ id: listing.product.id });
    const getProduct = vi.fn(async () => product);
    const patch = vi.fn(async () => makeListing());
    const patchProduct = vi.fn(async () => product);
    const onClose = vi.fn();

    render(
      <MenuItemEditor
        mode={{ kind: 'edit', listing }}
        categories={CATEGORIES}
        actions={makeActions({ getProduct, patch, patchProduct })}
        onClose={onClose}
        onCreated={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(getProduct).toHaveBeenCalled();
    });
    fireEvent.click(screen.getByTestId('menu-item-editor-save'));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(patch).not.toHaveBeenCalled();
    expect(patchProduct).not.toHaveBeenCalled();
  });
});

describe('MenuItemEditor — edit (product load failure → read-only fallback)', () => {
  it('logs the hydrate failure instead of swallowing it (L-8)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const listing = makeListing();
    const getProduct = vi.fn(async () => Promise.reject(new Error('load failed')));
    render(
      <MenuItemEditor
        mode={{ kind: 'edit', listing }}
        categories={CATEGORIES}
        actions={makeActions({ getProduct })}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await screen.findByText(/Catalog product/i);
    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes('product hydrate failed'))).toBe(true);
    warn.mockRestore();
  });

  it('renders the product read-only and patches only the listing', async () => {
    const listing = makeListing();
    const getProduct = vi.fn(async () => Promise.reject(new Error('load failed')));
    const patch = vi.fn(async () => makeListing({ priceCents: 5000 }));
    const patchProduct = vi.fn(async () => makeProduct());

    render(
      <MenuItemEditor
        mode={{ kind: 'edit', listing }}
        categories={CATEGORIES}
        actions={makeActions({ getProduct, patch, patchProduct })}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await screen.findByText(/Catalog product/i);
    // No editable product name field in read-only mode.
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Price'), { target: { value: '50.00' } });
    fireEvent.click(screen.getByTestId('menu-item-editor-save'));

    await waitFor(() => {
      expect(patch).toHaveBeenCalledWith(listing.id, expect.objectContaining({ priceCents: 5000 }));
    });
    expect(patchProduct).not.toHaveBeenCalled();
  });
});

describe('MenuItemEditor — edit (shared catalog product → fork on save)', () => {
  it('hydrates a shared product as editable and shows the fork note', async () => {
    const listing = makeListing();
    const product = makeProduct({ id: listing.product.id, shared: true, name: 'Shared Blend' });
    const getProduct = vi.fn(async () => product);

    render(
      <MenuItemEditor
        mode={{ kind: 'edit', listing }}
        categories={CATEGORIES}
        actions={makeActions({ getProduct })}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Shared Blend');
    });
    expect(screen.getByTestId('shared-product-fork-note')).toBeInTheDocument();
  });

  it('forks on save and points the saved row at the new product id', async () => {
    const listing = makeListing();
    const shared = makeProduct({ id: listing.product.id, shared: true, name: 'Shared Blend' });
    const forkedId = '01935f3d-0000-7000-8000-0000000000ff';
    const getProduct = vi.fn(async () => shared);
    // The API forks and returns the NEW owned product (a fresh id, shared:false).
    const patchProduct = vi.fn(async () => makeProduct({ id: forkedId, name: 'My Blend' }));
    const patch = vi.fn(async () => makeListing());
    const onSaved = vi.fn<(row: VendorListingWithProduct) => void>();

    render(
      <MenuItemEditor
        mode={{ kind: 'edit', listing }}
        categories={CATEGORIES}
        actions={makeActions({ getProduct, patchProduct, patch })}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onSaved={onSaved}
      />,
    );

    await waitFor(() => {
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Shared Blend');
    });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'My Blend' } });
    fireEvent.click(screen.getByTestId('menu-item-editor-save'));

    await waitFor(() => {
      expect(patchProduct).toHaveBeenCalledWith(
        listing.productId,
        expect.objectContaining({ name: 'My Blend' }),
      );
    });
    // The listing was untouched (no price/qty change), so only the product forked.
    expect(patch).not.toHaveBeenCalled();
    const savedRow = onSaved.mock.calls[0]?.[0];
    expect(savedRow?.productId).toBe(forkedId);
    expect(savedRow?.product.id).toBe(forkedId);
    expect(savedRow?.product.name).toBe('My Blend');
  });
});
