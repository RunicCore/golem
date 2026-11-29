import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isGeneratedModelClass, requireRecord, type GeneratedModelClass } from '../openapi/helpers.js';

/** Load the built pets model from a built project; returns the Owner, Cat, and Dog model classes. */
export async function loadPets(root: string): Promise<{ Owner: GeneratedModelClass; Cat: GeneratedModelClass; Dog: GeneratedModelClass }> {
  const pets = requireRecord(await import(pathToFileURL(path.join(root, 'build/pets.model.js')).href), 'pets module');
  const model = (name: string): GeneratedModelClass => {
    const value = pets[name];
    if (!isGeneratedModelClass(value)) throw new TypeError(`${name} must be a generated model class`);
    return value;
  };
  return { Owner: model('Owner'), Cat: model('Cat'), Dog: model('Dog') };
}
