import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  Equals,
  IsArray,
  IsDate,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Min,
  MinLength,
  Validate,
  ValidateIf,
  ValidateNested,
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from 'class-validator';
import 'reflect-metadata';

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isCalendarDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const days = month === 2 ? (isLeapYear(year) ? 29 : 28) : (month === 4 || month === 6 || month === 9 || month === 11) ? 30 : 31;
  return day <= days;
}

function isClockTime(hour: number, minute: number, second: number, offset: number): boolean {
  if (hour > 23 || minute > 59 || second > 60) return false;
  if (second < 60) return true;
  return (((hour * 60 + minute - offset) % 1440) + 1440) % 1440 === 23 * 60 + 59;
}

function twoDigitsAt(text: string, index: number): number {
  const tens = text.charCodeAt(index) - 48;
  const ones = text.charCodeAt(index + 1) - 48;
  return tens >= 0 && tens <= 9 && ones >= 0 && ones <= 9 ? tens * 10 + ones : -1;
}

function isRfc3339DateTime(text: string): boolean {
  const separator = text.charCodeAt(10);
  if (text.length < 20 || (separator !== 84 && separator !== 116)) return false;
  if (text.charCodeAt(4) !== 45 || text.charCodeAt(7) !== 45 || text.charCodeAt(13) !== 58 || text.charCodeAt(16) !== 58) return false;
  const century = twoDigitsAt(text, 0);
  const yearOfCentury = twoDigitsAt(text, 2);
  const month = twoDigitsAt(text, 5);
  const day = twoDigitsAt(text, 8);
  const hour = twoDigitsAt(text, 11);
  const minute = twoDigitsAt(text, 14);
  const second = twoDigitsAt(text, 17);
  if ((century | yearOfCentury | month | day | hour | minute | second) < 0) return false;
  if (!isCalendarDay(century * 100 + yearOfCentury, month, day)) return false;
  let end = 19;
  if (text.charCodeAt(end) === 46) {
    end++;
    const fractionStart = end;
    for (let digit = text.charCodeAt(end) - 48; digit >= 0 && digit <= 9; digit = text.charCodeAt(end) - 48) end++;
    if (end === fractionStart) return false;
  }
  const zone = text.charCodeAt(end);
  if ((zone === 90 || zone === 122) && end + 1 === text.length) return isClockTime(hour, minute, second, 0);
  if ((zone !== 43 && zone !== 45) || end + 6 !== text.length || text.charCodeAt(end + 3) !== 58) return false;
  const offsetHour = twoDigitsAt(text, end + 1);
  const offsetMinute = twoDigitsAt(text, end + 4);
  if (offsetHour < 0 || offsetMinute < 0 || offsetHour > 23 || offsetMinute > 59) return false;
  return isClockTime(hour, minute, second, (zone === 45 ? -1 : 1) * (offsetHour * 60 + offsetMinute));
}

const parseStrictDate = (value: unknown): unknown =>
  typeof value === 'string' ? (isRfc3339DateTime(value) ? new Date(value) : new Date(Number.NaN)) : value;

export class LineItem {
  @IsString()
  @MinLength(3)
  sku!: string;

  @IsInt()
  @Min(0)
  quantity!: number;

  @IsNumber()
  @Min(0)
  price!: number;
}

@ValidatorConstraint({ name: 'notReservedCurrency', async: false })
class NotReservedCurrencyConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value === 'string' && value !== 'XXX' && /^[A-Z]{3}$/.test(value);
  }

  defaultMessage(_arguments: ValidationArguments): string {
    return 'Currency XXX is reserved.';
  }
}

@ValidatorConstraint({ name: 'notBlank', async: false })
class NotBlankConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value === 'string' && value.trim().length > 0;
  }

  defaultMessage(_arguments: ValidationArguments): string {
    return 'blank';
  }
}

@ValidatorConstraint({ name: 'stringRecord', async: false })
class StringRecordConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    for (const entry of Object.values(value)) {
      if (typeof entry !== 'string') return false;
    }
    return true;
  }

  defaultMessage(_arguments: ValidationArguments): string {
    return 'flags must be a record of strings.';
  }
}

@ValidatorConstraint({ name: 'rfc3339DateTime', async: false })
class Rfc3339DateTimeConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value === 'string' && isRfc3339DateTime(value);
  }

  defaultMessage(_arguments: ValidationArguments): string {
    return 'must be a valid RFC 3339 date-time string.';
  }
}

export class SdkMoney {
  @IsNumber()
  @Min(0)
  amount!: number;

  @IsString()
  @Validate(NotReservedCurrencyConstraint)
  currency!: string;
}

export class CheckoutItem {
  @IsString()
  @MinLength(3)
  sku!: string;
}

export class CheckoutBag {
  @IsString()
  lane!: string;
}

export class CheckoutChannelOpen {
  @Equals('open')
  kind!: 'open';
}

export class CheckoutChannelHold {
  @Equals('hold')
  kind!: 'hold';

  @Transform(({ value }) => parseStrictDate(value), { toClassOnly: true })
  @IsDate()
  until!: Date;
}

export class Checkout {
  @ValidateNested()
  @Type(() => SdkMoney)
  money!: SdkMoney;

  @IsString()
  @Validate(NotBlankConstraint)
  note!: string;

  @Transform(({ value }) => (typeof value === 'string' ? (/^[0-9a-f]+$/.test(value) ? Number.parseInt(value, 16) : Number.NaN) : value), { toClassOnly: true })
  @Transform(({ value }) => (typeof value === 'number' ? value.toString(16) : value), { toPlainOnly: true })
  @IsInt()
  @Min(1)
  code!: number;

  @Transform(({ value }) => parseStrictDate(value), { toClassOnly: true })
  @IsDate()
  when!: Date;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CheckoutItem)
  items!: CheckoutItem[];

  @ValidateNested()
  @Type(() => LineItem)
  primary!: LineItem;

  @IsObject()
  @Validate(StringRecordConstraint)
  flags!: Record<string, string>;

  @ValidateNested()
  @Type(() => Object, {
    discriminator: {
      property: 'kind',
      subTypes: [
        { name: 'open', value: CheckoutChannelOpen },
        { name: 'hold', value: CheckoutChannelHold },
      ],
    },
    keepDiscriminatorProperty: true,
  })
  channel!: CheckoutChannelOpen | CheckoutChannelHold;

  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(2)
  @Transform(({ value }) => (Array.isArray(value) ? value.map(parseStrictDate) : value), { toClassOnly: true })
  @IsDate({ each: true })
  span!: [Date, Date];

  @ValidateIf((_, value) => value !== null)
  @Transform(({ value }) => (value === null ? null : parseStrictDate(value)), { toClassOnly: true })
  @IsDate()
  hold!: Date | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => CheckoutBag)
  bag?: CheckoutBag;

  @IsOptional()
  @IsString()
  memo?: string;
}

// Dates stay date-time strings, and nothing converts.
export class PlainLineItem {
  @IsString()
  @MinLength(3)
  sku!: string;

  @IsInt()
  @Min(0)
  quantity!: number;

  @IsNumber()
  @Min(0)
  price!: number;
}

export class PlainMoney {
  @IsNumber()
  @Min(0)
  amount!: number;

  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currency!: string;
}

export class PlainItem {
  @IsString()
  @MinLength(3)
  sku!: string;
}

export class PlainBag {
  @IsString()
  lane!: string;
}

export class PlainChannelOpen {
  @Equals('open')
  kind!: 'open';
}

export class PlainChannelHold {
  @Equals('hold')
  kind!: 'hold';

  @Validate(Rfc3339DateTimeConstraint)
  until!: string;
}

export class CheckoutPlain {
  @ValidateNested()
  @Type(() => PlainMoney)
  money!: PlainMoney;

  @IsString()
  @MinLength(1)
  note!: string;

  @IsString()
  @Matches(/^[0-9a-f]+$/)
  code!: string;

  @Validate(Rfc3339DateTimeConstraint)
  when!: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PlainItem)
  items!: PlainItem[];

  @ValidateNested()
  @Type(() => PlainLineItem)
  primary!: PlainLineItem;

  @IsObject()
  @Validate(StringRecordConstraint)
  flags!: Record<string, string>;

  @ValidateNested()
  @Type(() => Object, {
    discriminator: {
      property: 'kind',
      subTypes: [
        { name: 'open', value: PlainChannelOpen },
        { name: 'hold', value: PlainChannelHold },
      ],
    },
    keepDiscriminatorProperty: true,
  })
  channel!: PlainChannelOpen | PlainChannelHold;

  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(2)
  @Validate(Rfc3339DateTimeConstraint, { each: true })
  span!: [string, string];

  @ValidateIf((_, value) => value !== null)
  @Validate(Rfc3339DateTimeConstraint)
  hold!: string | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => PlainBag)
  bag?: PlainBag;

  @IsOptional()
  @IsString()
  memo?: string;
}
