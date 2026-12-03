'use client';

/**
 * The product half of the unified Menu item editor: form state, client-side
 * validation (identity + potency + the beverage statutory caps preview), the
 * create/patch payload mapper, and the field controls themselves.
 *
 * Numeric potency/weight ride as DECIMAL STRINGS end-to-end (the API stores
 * NUMERIC(10,3)); this form compares them with decimal.js, never float math.
 * The admission rules previewed here (positive weight / THC for capped types,
 * the beverage caps and per-unit consistency) come from `@dankdash/compliance`
 * (`productPotencyViolations`, `MN_BEVERAGE_LIMITS`), the same code the API
 * runs. They are a UX preview only — the server re-validates every write and
 * is authoritative.
 * Photos are managed by the editor via {@link ImageUploadField}, not here.
 */
import {
  MN_BEVERAGE_LIMITS,
  productPotencyViolationMessage,
  productPotencyViolations,
} from '@dankdash/compliance';
import { Decimal } from 'decimal.js';
import { type ReactNode } from 'react';
import {
  type CreateVendorProductInput,
  type ProductCategory,
  type ProductType,
  type StrainType,
  type VendorProduct,
} from '../../lib/api/vendor-products.js';
import { Input } from '../ui/input.js';

export const PRODUCT_TYPES: readonly ProductType[] = [
  'flower',
  'preroll',
  'infused_preroll',
  'vape',
  'edible',
  'beverage',
  'concentrate',
  'tincture',
  'topical',
  'accessory',
  'seed',
  'clone',
];
export const STRAIN_TYPES: readonly StrainType[] = [
  'indica',
  'sativa',
  'hybrid',
  'cbd',
  'balanced',
];

export const BEVERAGE_MAX_MG_PER_SERVING = MN_BEVERAGE_LIMITS.thcMgPerServingMax.toString();
export const BEVERAGE_MAX_SERVINGS = MN_BEVERAGE_LIMITS.servingsPerContainerMax;

const DECIMAL_RE = /^\d+(\.\d+)?$/u;
const SELECT_CLASS =
  'h-10 w-full rounded-md border border-outline bg-surface px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-moss-500 disabled:opacity-50';

export interface ProductFormState {
  brand: string;
  name: string;
  description: string;
  categoryId: string;
  productType: ProductType;
  strainType: '' | StrainType;
  thcMgPerUnit: string;
  cbdMgPerUnit: string;
  weightGramsPerUnit: string;
  servingCount: string;
  thcMgPerServing: string;
  effectsTags: string;
  flavorTags: string;
}

export function emptyProductForm(categories: readonly ProductCategory[]): ProductFormState {
  return {
    brand: '',
    name: '',
    description: '',
    categoryId: categories[0]?.id ?? '',
    productType: 'flower',
    strainType: '',
    thcMgPerUnit: '',
    cbdMgPerUnit: '',
    weightGramsPerUnit: '',
    servingCount: '',
    thcMgPerServing: '',
    effectsTags: '',
    flavorTags: '',
  };
}

export function seedProductForm(product: VendorProduct): ProductFormState {
  return {
    brand: product.brand,
    name: product.name,
    description: product.description ?? '',
    categoryId: product.categoryId,
    productType: product.productType,
    strainType: product.strainType ?? '',
    thcMgPerUnit: product.thcMgPerUnit,
    cbdMgPerUnit: product.cbdMgPerUnit,
    weightGramsPerUnit: product.weightGramsPerUnit,
    servingCount: product.servingCount === null ? '' : String(product.servingCount),
    thcMgPerServing: product.thcMgPerServing ?? '',
    effectsTags: product.effectsTags.join(', '),
    flavorTags: product.flavorTags.join(', '),
  };
}

function parseTags(raw: string): readonly string[] {
  return raw
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '');
}

/**
 * Returns a human-readable message for the first invalid field, or null when
 * the form is submittable. Mirrors the server's admission rules so the vendor
 * gets fast feedback; the server still re-validates.
 */
export function validateProductForm(form: ProductFormState): string | null {
  if (form.brand.trim() === '') return 'Brand is required.';
  if (form.name.trim() === '') return 'Name is required.';
  if (form.categoryId === '') return 'Pick a category.';
  if (!DECIMAL_RE.test(form.thcMgPerUnit)) {
    return 'THC (mg per unit) must be a number like 875.000.';
  }
  for (const [label, v] of [
    ['CBD', form.cbdMgPerUnit],
    ['Weight', form.weightGramsPerUnit],
    ['THC per serving', form.thcMgPerServing],
  ] as const) {
    if (v.trim() !== '' && !DECIMAL_RE.test(v)) return `${label} must be a number or blank.`;
  }
  if (form.servingCount.trim() !== '' && !/^\d+$/u.test(form.servingCount)) {
    return 'Servings per container must be a whole number or blank.';
  }
  const violations = productPotencyViolations({
    productType: form.productType,
    weightGramsPerUnit: new Decimal(
      form.weightGramsPerUnit.trim() === '' ? '0' : form.weightGramsPerUnit,
    ),
    thcMgPerUnit: new Decimal(form.thcMgPerUnit),
    thcMgPerServing: form.thcMgPerServing.trim() === '' ? null : new Decimal(form.thcMgPerServing),
    servingCount: form.servingCount.trim() === '' ? null : Number.parseInt(form.servingCount, 10),
  });
  const first = violations[0];
  if (first !== undefined) return productPotencyViolationMessage(first);
  return null;
}

/** Maps the (already-validated) form + photo keys onto the create/patch payload. */
export function productFormToInput(
  form: ProductFormState,
  imageKeys: readonly string[],
): CreateVendorProductInput {
  return {
    categoryId: form.categoryId,
    brand: form.brand.trim(),
    name: form.name.trim(),
    description: form.description.trim() === '' ? null : form.description.trim(),
    productType: form.productType,
    strainType: form.strainType === '' ? null : form.strainType,
    thcMgPerUnit: form.thcMgPerUnit,
    cbdMgPerUnit: form.cbdMgPerUnit.trim() === '' ? '0' : form.cbdMgPerUnit,
    weightGramsPerUnit: form.weightGramsPerUnit.trim() === '' ? '0' : form.weightGramsPerUnit,
    servingCount: form.servingCount.trim() === '' ? null : Number.parseInt(form.servingCount, 10),
    thcMgPerServing: form.thcMgPerServing.trim() === '' ? null : form.thcMgPerServing,
    effectsTags: parseTags(form.effectsTags),
    flavorTags: parseTags(form.flavorTags),
    imageKeys,
  };
}

export interface ProductFieldsProps {
  readonly form: ProductFormState;
  readonly categories: readonly ProductCategory[];
  readonly disabled: boolean;
  readonly onField: <K extends keyof ProductFormState>(key: K, value: ProductFormState[K]) => void;
}

export function ProductFields({
  form,
  categories,
  disabled,
  onField,
}: ProductFieldsProps): ReactNode {
  const isBeverage = form.productType === 'beverage';
  return (
    <>
      <Field label="Brand">
        <Input
          value={form.brand}
          onChange={(e) => {
            onField('brand', e.target.value);
          }}
          disabled={disabled}
        />
      </Field>
      <Field label="Name">
        <Input
          value={form.name}
          onChange={(e) => {
            onField('name', e.target.value);
          }}
          disabled={disabled}
        />
      </Field>
      <Field label="Description">
        <textarea
          value={form.description}
          onChange={(e) => {
            onField('description', e.target.value);
          }}
          disabled={disabled}
          rows={3}
          className="w-full rounded-md border border-outline bg-surface px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-moss-500 disabled:opacity-50"
        />
      </Field>

      <div className="grid grid-cols-2 gap-4">
        <Field label="Category">
          <select
            value={form.categoryId}
            onChange={(e) => {
              onField('categoryId', e.target.value);
            }}
            disabled={disabled}
            className={SELECT_CLASS}
            data-testid="product-fields-category"
          >
            {categories.length === 0 ? <option value="">No categories</option> : null}
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.displayName}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Type">
          <select
            value={form.productType}
            onChange={(e) => {
              onField('productType', e.target.value as ProductType);
            }}
            disabled={disabled}
            className={SELECT_CLASS}
            data-testid="product-fields-type"
          >
            {PRODUCT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t.replace(/_/gu, ' ')}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <Field label="Strain">
          <select
            value={form.strainType}
            onChange={(e) => {
              onField('strainType', e.target.value as '' | StrainType);
            }}
            disabled={disabled}
            className={SELECT_CLASS}
          >
            <option value="">—</option>
            {STRAIN_TYPES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </Field>
        <Field label="THC (mg/unit)">
          <Input
            value={form.thcMgPerUnit}
            onChange={(e) => {
              onField('thcMgPerUnit', e.target.value);
            }}
            disabled={disabled}
            inputMode="decimal"
            placeholder="875.000"
          />
        </Field>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <Field label="CBD (mg/unit)">
          <Input
            value={form.cbdMgPerUnit}
            onChange={(e) => {
              onField('cbdMgPerUnit', e.target.value);
            }}
            disabled={disabled}
            inputMode="decimal"
            placeholder="0"
          />
        </Field>
        <Field label="Weight (g/unit)">
          <Input
            value={form.weightGramsPerUnit}
            onChange={(e) => {
              onField('weightGramsPerUnit', e.target.value);
            }}
            disabled={disabled}
            inputMode="decimal"
            placeholder="3.500"
          />
        </Field>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <Field label="Servings / container">
          <Input
            value={form.servingCount}
            onChange={(e) => {
              onField('servingCount', e.target.value);
            }}
            disabled={disabled}
            inputMode="numeric"
            placeholder="—"
          />
        </Field>
        <Field label="THC (mg/serving)">
          <Input
            value={form.thcMgPerServing}
            onChange={(e) => {
              onField('thcMgPerServing', e.target.value);
            }}
            disabled={disabled}
            inputMode="decimal"
            placeholder="—"
          />
        </Field>
      </div>
      {isBeverage ? (
        <p className="rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-xs text-warning">
          Beverages are capped at {BEVERAGE_MAX_MG_PER_SERVING}mg THC per serving and{' '}
          {BEVERAGE_MAX_SERVINGS} servings per container, and THC per unit must equal THC per
          serving × servings (Minn. Stat. § 342.27, subd. (e)).
        </p>
      ) : null}

      <Field label="Effects (comma-separated)">
        <Input
          value={form.effectsTags}
          onChange={(e) => {
            onField('effectsTags', e.target.value);
          }}
          disabled={disabled}
          placeholder="relaxed, happy"
        />
      </Field>
      <Field label="Flavors (comma-separated)">
        <Input
          value={form.flavorTags}
          onChange={(e) => {
            onField('flavorTags', e.target.value);
          }}
          disabled={disabled}
          placeholder="citrus, pine"
        />
      </Field>
    </>
  );
}

function Field({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}): ReactNode {
  // Wrap the control in the <label> so it's associated for assistive tech (and
  // getByLabelText) without threading a generated id through every input.
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium text-secondary">{label}</span>
      {children}
    </label>
  );
}
