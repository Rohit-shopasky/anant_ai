/**
 * Decorator that marks a controller or method as requiring a specific module to be enabled.
 * The module ID must match an entry in organizationMasterData.menuItemsConfig with enabled: true
 * @param moduleId - e.g., 'pregnancy', 'ivf-cycles', 'iui-cycles', 'art-bank'
 */
export function ModuleGuard(moduleId: string): ClassDecorator & MethodDecorator {
  return function (object: Object, methodName?: string | symbol) {
    Reflect.defineMetadata('guard:moduleId', moduleId, methodName ? (object as any)[methodName] : object)
  }
}
