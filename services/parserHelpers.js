import { v4 as uuidv4 } from 'uuid';

export function makeIdSafe() {
  return uuidv4();
}
