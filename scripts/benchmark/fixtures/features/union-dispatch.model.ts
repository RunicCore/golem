import { model, type IModel } from '@exprtlabs/golem/model';
import type { Discriminator } from '@exprtlabs/golem/tags';

/**
 * Two models with one wire value: a list of events, each one of four shapes picked by the `kind` tag. In TaggedEvents
 * the shapes are inline objects, so the encoder dispatches on the tag of a plain object. In ClassEvents they are
 * generated model classes, so the encoder picks the branch by the instance's class and then checks the tag. Each shape holds
 * a date, so both models convert a value in every event.
 */
export type TTaggedEvents = IModel<{
  events: ((
    | { kind: 'circle'; radius: number; label: string; at: Date }
    | { kind: 'rect'; width: number; height: number; label: string; at: Date }
    | { kind: 'line'; length: number; label: string; at: Date }
    | { kind: 'text'; text: string; size: number; at: Date }
  ) & Discriminator<'kind'>)[];
}>;
export class TaggedEvents extends model<TTaggedEvents>() {}

export type TClassCircle = IModel<{ kind: 'circle'; radius: number; label: string; at: Date }>;
export class ClassCircle extends model<TClassCircle>() {}
export type TClassRect = IModel<{ kind: 'rect'; width: number; height: number; label: string; at: Date }>;
export class ClassRect extends model<TClassRect>() {}
export type TClassLine = IModel<{ kind: 'line'; length: number; label: string; at: Date }>;
export class ClassLine extends model<TClassLine>() {}
export type TClassText = IModel<{ kind: 'text'; text: string; size: number; at: Date }>;
export class ClassText extends model<TClassText>() {}

export type TClassEvents = IModel<{ events: ((ClassCircle | ClassRect | ClassLine | ClassText) & Discriminator<'kind'>)[] }>;
export class ClassEvents extends model<TClassEvents>() {}
