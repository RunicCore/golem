import { model, type IModel, type IObject, type ModelInit } from '@exprtlabs/golem/model';
import type { MinLength, TSerde, TValidation, Discriminator } from '@exprtlabs/golem/tags';
import type { Money } from './sdk/index.js';
import { extraMoney, notBlank, positive, encodeHex, decodeHex } from './rules.js';
export type TJsonLineItem = IObject<{ sku: string & MinLength<3>; quantity: number; price: number }>;
export type TLineItem = IModel<{ sku: string & MinLength<3>; quantity: number; price: number }>;
export class LineItem extends model<TLineItem>() { constructor(values: Partial<ModelInit<TLineItem>> = {}) { super(values); } }
export type TJsonCheckout = IObject<{
  money: Money & TValidation<typeof extraMoney>;
  note: string & TValidation<typeof notBlank>;
  code: number & TValidation<typeof positive> & TSerde<typeof encodeHex, typeof decodeHex>;
  when: Date;
  items: Array<{ sku: string & MinLength<3> }>;
  primary: TJsonLineItem;
  flags: Record<string, string>;
  channel: ({ kind: 'open' } | { kind: 'hold'; until: Date }) & Discriminator<'kind'>;
  span: [Date, Date];
  hold: Date | null;
  bag?: { lane: string };
  memo?: string;
}>;
export type TCheckout = IModel<{
  money: Money & TValidation<typeof extraMoney>;
  note: string & TValidation<typeof notBlank>;
  code: number & TValidation<typeof positive> & TSerde<typeof encodeHex, typeof decodeHex>;
  when: Date;
  items: Array<{ sku: string & MinLength<3> }>;
  primary: LineItem;
  flags: Record<string, string>;
  channel: ({ kind: 'open' } | { kind: 'hold'; until: Date }) & Discriminator<'kind'>;
  span: [Date, Date];
  hold: Date | null;
  bag?: { lane: string };
  memo?: string;
}>;
export class Checkout extends model<TCheckout>() { constructor(values: Partial<ModelInit<TCheckout>> = {}) { super(values); } }