'use client';

/**
 * Unified Menu item editor — the single surface that replaces the old split
 * between the Products page's ProductEditor and the Menu page's listing
 * "override" panel. One slide-over edits everything a menu item is:
 *
 *   - CREATE: authors a product AND its listing together via the atomic
 *     `createItem` action (POST /v1/vendor/listings/with-product) — the vendor
 *     never sees the product/listing split.
 *   - EDIT: seeds from the listing row, then hydrates the full product form via
 *     `getProduct`, which resolves for both a vendor-owned product AND a shared
 *     catalog product the store lists (the latter flagged `shared: true`).
 *     Saving dispatches a product PATCH (name/potency/photos/…) and a listing
 *     PATCH (price/qty/visibility/override photos/…) as needed, then folds the
 *     merged row back to the table. Editing a shared product forks a private,
 *     store-owned copy server-side — the product PATCH returns a NEW product id,
 *     which the editor carries onto the merged row (the table refetch confirms).
 *     `getProduct` only fails on a genuine load error, in which case the product
 *     fields fall back to a read-only header and only the listing is edited.
 *
 * Compliance stays server-authoritative: the product form previews the beverage
 * caps for fast feedback, but every write is re-validated by the API and any
 * 422 surfaces here.
 */
import { Loader2, X } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { type uploadImageToStorage } from '../../lib/api/image-uploads.js';
import {
  type CreateMenuItemInput,
  type PatchVendorListingInput,
  type VendorListingWithProduct,
} from '../../lib/api/vendor-listings.js';
import {
  type ProductCategory,
  type PatchVendorProductInput,
  type VendorProduct,
} from '../../lib/api/vendor-products.js';
import {
  formatCentsForInput,
  parseInputToCents,
  parseInputToQuantity,
} from '../../lib/listings/format.js';
import { type VendorMenuActions } from '../../lib/listings/menu-actions.js';
import { createLogger } from '../../lib/log.js';
import { formatMoney } from '../../lib/orders/format.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { ImageUploadField } from './image-upload-field.js';
import {
  ProductFields,
  emptyProductForm,
  productFormToInput,
  seedProductForm,
  validateProductForm,
  type ProductFormState,
} from './product-fields.js';

export type MenuItemEditorMode =
  | { readonly kind: 'create' }
  | { readonly kind: 'edit'; readonly listing: VendorListingWithProduct };

export interface MenuItemEditorProps {
  readonly mode: MenuItemEditorMode;
  readonly categories: readonly ProductCategory[];
  readonly actions: Pick<
    VendorMenuActions,
    | 'createItem'
    | 'getProduct'
    | 'patch'
    | 'patchProduct'
    | 'requestProductImageUpload'
    | 'requestImageUpload'
  >;
  readonly onClose: () => void;
  /** A new item was created — parent prepends it. */
  readonly onCreated: (row: VendorListingWithProduct) => void;
  /** An existing item was edited — parent merges by id. */
  readonly onSaved: (row: VendorListingWithProduct) => void;
  readonly imageBaseUrl?: string;
  /** Test seam forwarded to the image uploaders. */
  readonly uploadToStorage?: typeof uploadImageToStorage;
}

interface ListingFormState {
  sku: string;
  priceInput: string;
  compareAtInput: string;
  quantityInput: string;
  metrcInput: string;
  isActive: boolean;
}

/** How the product half is presented in edit mode. */
type ProductLoad =
  | { readonly kind: 'loading' }
  | { readonly kind: 'owned'; readonly product: VendorProduct }
  | { readonly kind: 'readonly' };

function seedListingForm(listing: VendorListingWithProduct): ListingFormState {
  return {
    sku: listing.sku,
    priceInput: formatCentsForInput(listing.priceCents),
    compareAtInput:
      listing.compareAtPriceCents === null ? '' : formatCentsForInput(listing.compareAtPriceCents),
    quantityInput: String(listing.quantityAvailable),
    metrcInput: listing.metrcPackageTag ?? '',
    isActive: listing.isActive,
  };
}

const log = createLogger('menu-item-editor');

export function MenuItemEditor({
  mode,
  categories,
  actions,
  onClose,
  onCreated,
  onSaved,
  imageBaseUrl,
  uploadToStorage,
}: MenuItemEditorProps): ReactNode {
  const isEdit = mode.kind === 'edit';

  // In edit mode the product fields stay hidden behind the loading spinner
  // until `getProduct` reseeds this form, so a blank initial form is never
  // shown; create mode seeds from the (empty) category-defaulted form.
  const [productForm, setProductForm] = useState<ProductFormState>(() =>
    emptyProductForm(categories),
  );
  const [productImageKeys, setProductImageKeys] = useState<readonly string[]>(() =>
    mode.kind === 'edit' ? mode.listing.product.imageKeys : [],
  );
  const [listingForm, setListingForm] = useState<ListingFormState>(() =>
    mode.kind === 'edit'
      ? seedListingForm(mode.listing)
      : {
          sku: '',
          priceInput: '',
          compareAtInput: '',
          quantityInput: '0',
          metrcInput: '',
          isActive: true,
        },
  );
  const [listingImageKeys, setListingImageKeys] = useState<readonly string[]>(() =>
    mode.kind === 'edit' ? mode.listing.imageKeys : [],
  );
  const [productLoad, setProductLoad] = useState<ProductLoad>(() =>
    mode.kind === 'edit' ? { kind: 'loading' } : { kind: 'owned', product: PLACEHOLDER_OWNED },
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setProductField = useCallback(
    <K extends keyof ProductFormState>(key: K, value: ProductFormState[K]): void => {
      setProductForm((prev) => ({ ...prev, [key]: value }));
    },
    [],
  );

  // On edit-open, hydrate the full product (vendor-owned) or fall back to a
  // read-only header (shared catalog product → getProduct 404s).
  useEffect(() => {
    if (mode.kind !== 'edit') return;
    // Mutable holder (not a bare boolean) so the async body's guard reads the
    // value the cleanup writes — a bare `let` would be flow-narrowed to a
    // constant `false` and the guard flagged as dead.
    const run = { active: true };
    void (async () => {
      try {
        const product = await actions.getProduct(mode.listing.productId);
        if (!run.active) return;
        setProductForm(seedProductForm(product));
        setProductImageKeys(product.imageKeys);
        setProductLoad({ kind: 'owned', product });
      } catch (error) {
        if (!run.active) return;
        // 404 (shared catalog product) or a transient failure — either way the
        // vendor can't edit product-level fields, so present them read-only and
        // let listing edits proceed. Logged so a transient failure is visible.
        log.warn('product hydrate failed; showing product fields read-only', {
          productId: mode.listing.productId,
          error,
        });
        setProductLoad({ kind: 'readonly' });
      }
    })();
    return () => {
      run.active = false;
    };
  }, [actions, mode]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  const handleCreate = useCallback(async (): Promise<void> => {
    const productError = validateProductForm(productForm);
    if (productError !== null) {
      setError(productError);
      return;
    }
    const listing = buildCreateListing(listingForm);
    if (typeof listing === 'string') {
      setError(listing);
      return;
    }
    const payload: CreateMenuItemInput = {
      product: productFormToInput(productForm, productImageKeys),
      listing,
    };
    setBusy(true);
    setError(null);
    try {
      const row = await actions.createItem(payload);
      onCreated(row);
      onClose();
    } catch (err) {
      setError(extractMessage(err, "Couldn't add the item. Check the fields and retry."));
    } finally {
      setBusy(false);
    }
  }, [actions, listingForm, onClose, onCreated, productForm, productImageKeys]);

  const handleSaveEdit = useCallback(async (): Promise<void> => {
    if (mode.kind !== 'edit') return;
    const original = mode.listing;

    // Product patch (owned + validated + dirty). Narrowing on `productLoad.kind`
    // both gates on vendor-ownership and gives typed access to the loaded row
    // used as the dirty-check baseline.
    let productPatch: PatchVendorProductInput | null = null;
    if (productLoad.kind === 'owned') {
      const productError = validateProductForm(productForm);
      if (productError !== null) {
        setError(productError);
        return;
      }
      const next = productFormToInput(productForm, productImageKeys);
      const seed = productFormToInput(
        seedProductForm(productLoad.product),
        productLoad.product.imageKeys,
      );
      if (JSON.stringify(next) !== JSON.stringify(seed)) {
        productPatch = next;
      }
    }

    // Listing patch (only-changed fields, validated).
    const listingResult = buildListingPatch(listingForm, listingImageKeys, original);
    if (typeof listingResult === 'string') {
      setError(listingResult);
      return;
    }

    if (productPatch === null && listingResult === null) {
      onClose();
      return;
    }

    setBusy(true);
    setError(null);
    try {
      let mergedProductSummary = original.product;
      // The product id can change here: editing a SHARED catalog product forks a
      // private copy server-side and repoints this listing onto it, so the PATCH
      // returns a NEW product id. Track it and carry it onto the merged row so
      // subsequent edits target the fork (the table refetch confirms it).
      let nextProductId = original.productId;
      if (productPatch !== null) {
        const updated = await actions.patchProduct(original.productId, productPatch);
        mergedProductSummary = mergeProductIntoSummary(original.product, updated);
        nextProductId = updated.id;
      }
      let mergedListing: VendorListingWithProduct = {
        ...original,
        productId: nextProductId,
        product: mergedProductSummary,
      };
      if (listingResult !== null) {
        const updated = await actions.patch(original.id, listingResult);
        mergedListing = {
          ...mergedListing,
          ...updated,
          productId: nextProductId,
          product: mergedProductSummary,
        };
      }
      onSaved(mergedListing);
      onClose();
    } catch (err) {
      setError(extractMessage(err, "Couldn't save. Check the values and retry."));
    } finally {
      setBusy(false);
    }
  }, [
    actions,
    listingForm,
    listingImageKeys,
    mode,
    onClose,
    onSaved,
    productForm,
    productImageKeys,
    productLoad,
  ]);

  const title = isEdit ? 'Edit item' : 'Add item';
  const priceCentsPreview = parseInputToCents(listingForm.priceInput);

  return (
    <div className="fixed inset-0 z-40" data-testid="menu-item-editor-root">
      <button
        type="button"
        className="absolute inset-0 bg-surface-inverse/40 backdrop-blur-sm"
        aria-label="Close item editor"
        onClick={onClose}
        data-testid="menu-item-editor-backdrop"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="menu-item-editor-title"
        data-testid="menu-item-editor"
        className="absolute right-0 top-0 flex h-full w-full max-w-lg flex-col border-l border-outline bg-surface shadow-2xl"
      >
        <header className="flex items-center justify-between border-b border-outline px-6 py-4">
          <h2 id="menu-item-editor-title" className="text-lg font-semibold text-foreground">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-9 w-9 items-center justify-center rounded-full text-muted hover:bg-surface-subtle"
          >
            <X aria-hidden="true" className="h-5 w-5" />
          </button>
        </header>

        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
          <section aria-label="Product details" className="space-y-5">
            <SectionHeading>Product</SectionHeading>
            {productLoad.kind === 'loading' ? (
              <div className="flex items-center gap-2 text-sm text-muted">
                <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                Loading product…
              </div>
            ) : productLoad.kind === 'readonly' ? (
              <ReadOnlyProduct listing={(mode as { listing: VendorListingWithProduct }).listing} />
            ) : (
              <>
                {productLoad.product.shared ? (
                  <p
                    className="rounded-md border border-outline-subtle bg-surface-muted/40 px-3 py-2 text-xs text-muted"
                    data-testid="shared-product-fork-note"
                  >
                    This is a shared catalog product. Editing its details creates your store&apos;s
                    own copy — other stores&apos; menus are unaffected.
                  </p>
                ) : null}
                <ProductFields
                  form={productForm}
                  categories={categories}
                  disabled={busy}
                  onField={setProductField}
                />
                <ImageUploadField
                  label="Product photos"
                  helpText="Shown to shoppers for this product across the menu."
                  imageKeys={productImageKeys}
                  onChange={setProductImageKeys}
                  requestUpload={actions.requestProductImageUpload}
                  imageBaseUrl={imageBaseUrl}
                  disabled={busy}
                  testIdPrefix="product-photos"
                  uploadToStorage={uploadToStorage}
                />
              </>
            )}
          </section>

          <section aria-label="Pricing and availability" className="space-y-4">
            <SectionHeading>Pricing &amp; availability</SectionHeading>

            <Field label="SKU">
              <Input
                value={listingForm.sku}
                onChange={(e) => {
                  setListingForm((p) => ({ ...p, sku: e.target.value }));
                }}
                disabled={busy}
                autoComplete="off"
                placeholder="Your POS SKU"
              />
            </Field>

            <div className="grid grid-cols-2 gap-4">
              <Field label="Price">
                <MoneyInput
                  ariaLabel="Price"
                  value={listingForm.priceInput}
                  onChange={(v) => {
                    setListingForm((p) => ({ ...p, priceInput: v }));
                  }}
                  disabled={busy}
                  placeholder="45.00"
                />
              </Field>
              <Field label="Quantity">
                <Input
                  value={listingForm.quantityInput}
                  onChange={(e) => {
                    setListingForm((p) => ({ ...p, quantityInput: e.target.value }));
                  }}
                  disabled={busy}
                  inputMode="numeric"
                  placeholder="0"
                />
              </Field>
            </div>

            <Field label="Compare-at price">
              <MoneyInput
                ariaLabel="Compare-at price"
                value={listingForm.compareAtInput}
                onChange={(v) => {
                  setListingForm((p) => ({ ...p, compareAtInput: v }));
                }}
                disabled={busy}
                placeholder="Blank for none"
              />
            </Field>
            <p className="text-xs text-muted">
              Optional strike-through reference price. Must exceed the live price
              {priceCentsPreview !== null && priceCentsPreview > 0
                ? ` (${formatMoney(priceCentsPreview)})`
                : ''}
              .
            </p>

            <Field label="Metrc package tag">
              <Input
                value={listingForm.metrcInput}
                onChange={(e) => {
                  setListingForm((p) => ({ ...p, metrcInput: e.target.value }));
                }}
                disabled={busy}
                autoComplete="off"
                className="font-mono"
                placeholder="Blank for none"
              />
            </Field>

            {isEdit ? (
              <label className="flex items-center gap-3">
                <button
                  type="button"
                  role="switch"
                  aria-checked={listingForm.isActive}
                  aria-label={
                    listingForm.isActive
                      ? 'Visible on public menu — hide'
                      : 'Hidden from public menu — show'
                  }
                  onClick={() => {
                    setListingForm((p) => ({ ...p, isActive: !p.isActive }));
                  }}
                  disabled={busy}
                  className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-moss-500 focus-visible:ring-offset-2 disabled:opacity-50 ${
                    listingForm.isActive ? 'bg-moss-500' : 'bg-outline-strong'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`inline-block h-4 w-4 transform rounded-full bg-surface shadow transition-transform ${
                      listingForm.isActive ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </button>
                <span className="text-sm font-medium text-secondary">
                  {listingForm.isActive ? 'Visible on public menu' : 'Hidden from public menu'}
                </span>
              </label>
            ) : null}

            {isEdit ? (
              <ImageUploadField
                label="Listing-specific photos"
                helpText="Override photos for this listing only. With none set, the menu falls back to the product photos."
                imageKeys={listingImageKeys}
                onChange={setListingImageKeys}
                requestUpload={actions.requestImageUpload}
                imageBaseUrl={imageBaseUrl}
                disabled={busy}
                testIdPrefix="listing-photos"
                uploadToStorage={uploadToStorage}
              />
            ) : null}
          </section>

          {error !== null ? (
            <p
              role="alert"
              className="text-sm font-medium text-danger"
              data-testid="menu-item-editor-error"
            >
              {error}
            </p>
          ) : null}
        </div>

        <footer className="flex justify-end gap-2 border-t border-outline bg-surface-muted/40 px-6 py-4">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              void (isEdit ? handleSaveEdit() : handleCreate());
            }}
            disabled={busy || productLoad.kind === 'loading'}
            data-testid="menu-item-editor-save"
          >
            {busy ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : null}
            {isEdit ? 'Save changes' : 'Add item'}
          </Button>
        </footer>
      </div>
    </div>
  );
}

/**
 * A never-rendered placeholder so `productLoad` can be a non-null 'owned' state
 * in create mode without special-casing it in the JSX. In create mode the
 * product section always renders the editable fields; the placeholder product
 * is never read (create never patches).
 */
const PLACEHOLDER_OWNED: VendorProduct = {
  id: '',
  categoryId: '',
  brand: '',
  name: '',
  description: null,
  productType: 'flower',
  strainType: null,
  thcMgPerUnit: '0',
  cbdMgPerUnit: '0',
  weightGramsPerUnit: '0',
  servingCount: null,
  thcMgPerServing: null,
  imageKeys: [],
  effectsTags: [],
  flavorTags: [],
  createdAt: '',
  updatedAt: '',
  shared: false,
};

function mergeProductIntoSummary(
  summary: VendorListingWithProduct['product'],
  product: VendorProduct,
): VendorListingWithProduct['product'] {
  return {
    ...summary,
    // Carry the (possibly forked) product id so the compact summary and the
    // listing's productId agree after a shared-product edit forks a new copy.
    id: product.id,
    brand: product.brand,
    name: product.name,
    productType: product.productType,
    strainType: product.strainType,
    thcMgPerUnit: product.thcMgPerUnit,
    weightGramsPerUnit: product.weightGramsPerUnit,
    imageKeys: product.imageKeys,
  };
}

/** Parses/validates the create listing sub-payload; returns a message on error. */
function buildCreateListing(form: ListingFormState): CreateMenuItemInput['listing'] | string {
  const sku = form.sku.trim();
  if (sku === '') return 'SKU is required.';
  const priceCents = parseInputToCents(form.priceInput);
  if (priceCents === null || priceCents <= 0) return 'Price must be a positive amount.';
  const compareAt = parseCompareAt(form.compareAtInput);
  if (compareAt === 'invalid') return 'Compare-at must be a positive amount, or blank.';
  if (compareAt !== null && compareAt <= priceCents) {
    return 'Compare-at price must exceed the live price.';
  }
  const quantity = parseInputToQuantity(form.quantityInput);
  if (quantity === null) return 'Quantity must be a non-negative whole number.';
  const metrc = form.metrcInput.trim();
  return {
    sku,
    priceCents,
    ...(compareAt !== null ? { compareAtPriceCents: compareAt } : {}),
    quantityAvailable: quantity,
    ...(metrc !== '' ? { metrcPackageTag: metrc } : {}),
  };
}

/**
 * Diffs the listing form against the persisted row, returning only the changed
 * fields (or null when nothing changed) so the PATCH is never an empty-body
 * 422. Returns a message string on a validation error.
 */
function buildListingPatch(
  form: ListingFormState,
  imageKeys: readonly string[],
  original: VendorListingWithProduct,
): PatchVendorListingInput | null | string {
  const patch: {
    sku?: string;
    priceCents?: number;
    compareAtPriceCents?: number | null;
    quantityAvailable?: number;
    metrcPackageTag?: string | null;
    isActive?: boolean;
    imageKeys?: readonly string[];
  } = {};

  const sku = form.sku.trim();
  if (sku === '') return 'SKU is required.';
  if (sku !== original.sku) patch.sku = sku;

  const priceCents = parseInputToCents(form.priceInput);
  if (priceCents === null || priceCents <= 0) return 'Price must be a positive amount.';
  if (priceCents !== original.priceCents) patch.priceCents = priceCents;

  const compareAt = parseCompareAt(form.compareAtInput);
  if (compareAt === 'invalid') return 'Compare-at must be a positive amount, or blank.';
  const nextPrice = patch.priceCents ?? original.priceCents;
  if (compareAt !== null && compareAt <= nextPrice) {
    return 'Compare-at price must exceed the live price.';
  }
  if (compareAt !== original.compareAtPriceCents) patch.compareAtPriceCents = compareAt;

  const quantity = parseInputToQuantity(form.quantityInput);
  if (quantity === null) return 'Quantity must be a non-negative whole number.';
  if (quantity !== original.quantityAvailable) patch.quantityAvailable = quantity;

  const metrcTrimmed = form.metrcInput.trim();
  const metrc = metrcTrimmed === '' ? null : metrcTrimmed;
  if (metrc !== original.metrcPackageTag) patch.metrcPackageTag = metrc;

  if (form.isActive !== original.isActive) patch.isActive = form.isActive;

  if (!arraysEqual(imageKeys, original.imageKeys)) patch.imageKeys = imageKeys;

  return Object.keys(patch).length === 0 ? null : patch;
}

function parseCompareAt(raw: string): number | null | 'invalid' {
  if (raw.trim() === '') return null;
  const cents = parseInputToCents(raw);
  if (cents === null || cents <= 0) return 'invalid';
  return cents;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function extractMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return fallback;
}

function SectionHeading({ children }: { readonly children: ReactNode }): ReactNode {
  return <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted">{children}</h3>;
}

function Field({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium text-secondary">{label}</span>
      {children}
    </label>
  );
}

function MoneyInput({
  ariaLabel,
  value,
  onChange,
  disabled,
  placeholder,
}: {
  readonly ariaLabel: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled: boolean;
  readonly placeholder?: string;
}): ReactNode {
  return (
    <div className="relative">
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted"
      >
        $
      </span>
      <Input
        // Explicit label so the `$` affix isn't folded into the accessible name.
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
        inputMode="decimal"
        disabled={disabled}
        placeholder={placeholder}
        className="pl-6"
      />
    </div>
  );
}

function ReadOnlyProduct({ listing }: { readonly listing: VendorListingWithProduct }): ReactNode {
  const p = listing.product;
  return (
    <div className="space-y-2 rounded-lg border border-outline-subtle bg-surface-muted/40 px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-foreground">
          {p.brand} — {p.name}
        </p>
        <Badge tone="neutral">Catalog product</Badge>
      </div>
      <p className="text-xs text-muted">
        <span className="capitalize">{p.productType.replace(/_/gu, ' ')}</span>
        {p.strainType !== null ? <span className="capitalize"> · {p.strainType}</span> : null}
        {' · '}
        {p.thcMgPerUnit} mg THC
      </p>
      <p className="text-xs text-muted">
        This product is from the shared catalog — its details are managed centrally. You can still
        set price, availability, and listing-specific photos below.
      </p>
    </div>
  );
}
