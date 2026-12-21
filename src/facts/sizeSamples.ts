/**
 * Spec 60 R2 — one raw size reading of a function, class or interface. `entityType` distinguishes a reducer (`function`) from a
 * mega-component (`class`) in the distribution tail; `fileType` is the source
 * extension (`ts`/`tsx`/`js`/`go`) so a tail entry is attributable at a glance.
 */
export interface SizeSample {
  measure: 'function-length' | 'parameter-count' | 'complexity' | 'class-size' | 'interface-size';
  value: number;
  entityType: 'function' | 'method' | 'class' | 'interface';
  fileType: string;
  file: string;
  name: string;
}
