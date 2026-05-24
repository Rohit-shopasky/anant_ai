/**
 * Decorator that marks a method as requiring a specific treatment type to be available.
 * The treatment type must exist in organizationMasterData.sopTreatmentTypes
 * @param treatmentType - e.g., 'OBSTETRIC', 'IVF', 'IUI', 'DONOR', 'EGG_FREEZING'
 */
export function TreatmentTypeGuard(treatmentType: string): ClassDecorator & MethodDecorator {
  return function (object: Object, methodName?: string | symbol) {
    Reflect.defineMetadata('guard:treatmentType', treatmentType, methodName ? (object as any)[methodName] : object)
  }
}
