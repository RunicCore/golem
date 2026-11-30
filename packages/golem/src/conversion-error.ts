import {
  createTranslatedIssue,
  IssueRepresentation,
  IssueSource,
  LibError,
  LibErrorKind,
  type DeserializationReasonKind,
  type IssueDetail,
  type IssuePath,
} from './errors.js';

/** The model path of the field being converted; conversion pushes and pops it. Internal. */
export const activeConversionPath: (string | number)[] = [];

export interface ConversionErrorDetail {
  readonly reasonKind?: DeserializationReasonKind;
  readonly property?: string;
  readonly value?: string;
  readonly maxDepth?: number;
  readonly expected?: string;
  /** When true, the caller's message is kept verbatim and marked final (e.g. a user deserializer exception). */
  readonly final?: boolean;
}

export function conversionError(
  kind: LibErrorKind.Serialization | LibErrorKind.Deserialization,
  message: string,
  path: IssuePath = activeConversionPath,
  cause?: unknown,
  causedByInput = false,
  extra?: ConversionErrorDetail,
): LibError {
  const detail: IssueDetail = kind === LibErrorKind.Serialization
    ? { code: 'serialization' }
    : {
      code: 'deserialization',
      ...(extra?.reasonKind === undefined ? {} : { reasonKind: extra.reasonKind }),
      ...(extra?.property === undefined ? {} : { property: extra.property }),
      ...(extra?.value === undefined ? {} : { value: extra.value }),
      ...(extra?.maxDepth === undefined ? {} : { maxDepth: extra.maxDepth }),
      ...(extra?.expected === undefined ? {} : { expected: extra.expected }),
    };
  const hasKeyedTemplate = kind === LibErrorKind.Deserialization
    && (extra?.reasonKind === 'unknownDiscriminator'
      || extra?.reasonKind === 'maxDepth'
      || extra?.reasonKind === 'expectedObject');
  const issue = createTranslatedIssue(detail, path, IssueSource.Serde, {
    representation: kind === LibErrorKind.Serialization ? IssueRepresentation.Model : IssueRepresentation.Wire,
    message,
    final: extra?.final === true || !hasKeyedTemplate,
  });
  return new LibError(kind, issue.message, [issue], {
    ...(cause === undefined ? {} : { cause }),
    causedByInput,
  });
}
