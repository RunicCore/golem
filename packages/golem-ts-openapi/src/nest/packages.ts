// The packages whose decorators the nest/runic extensions and the docs job read.
import { assertNever } from '@exprtlabs/golem/internal/generator-support';

/** The package of the Nest framework decorators (`@Controller`, `@Body`, `@Version`). */
export const NEST_COMMON = '@nestjs/common' as const;
/** The package of the Swagger decorators (`@ApiProperty`, `@ApiOperation`). */
export const NEST_SWAGGER = '@nestjs/swagger' as const;
/** The package of the Runic framework and OpenAPI decorators (`@Controller`, `@Body`, `@ApiOperation`). */
export const RUNIC_CORE = '@runic/core' as const;
/** The package of the stamp decorators that the rewrite writes. */
export const OWN_PACKAGE = '@exprtlabs/golem-ts-openapi' as const;
/** The packages that `decoratorIdentity` and `decoratorPackageOf` name a Nest decorator by. */
export const DECORATOR_PACKAGES: readonly string[] = [NEST_COMMON, NEST_SWAGGER];

export type ControllerFramework = 'nest' | 'runic';

export interface DecoratorCatalog {
  readonly kind: ControllerFramework;
  readonly httpPackages: readonly string[];
  readonly openApiPackages: readonly string[];
  readonly allPackages: readonly string[];
}

export const NEST_CATALOG: DecoratorCatalog = {
  kind: 'nest',
  httpPackages: [NEST_COMMON],
  openApiPackages: [NEST_SWAGGER],
  allPackages: [NEST_COMMON, NEST_SWAGGER],
};

export const RUNIC_CATALOG: DecoratorCatalog = {
  kind: 'runic',
  httpPackages: [RUNIC_CORE],
  openApiPackages: [RUNIC_CORE],
  allPackages: [RUNIC_CORE],
};

export function catalogFor(framework: ControllerFramework): DecoratorCatalog {
  switch (framework) {
    case 'nest': return NEST_CATALOG;
    case 'runic': return RUNIC_CATALOG;
    default: return assertNever(framework);
  }
}
