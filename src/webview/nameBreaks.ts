/**
 * Pieces a file name may break between: after `.`, `-`, `_` or a space, and between the
 * words of a camelCase name. `appointment.availability.service.test.ts` breaks as a reader
 * would, never inside `availability`.
 */
export function breakPoints(name: string): string[] {
  const pieces = name.match(/[^.\-_ ]+[.\-_ ]*|[.\-_ ]+/g) ?? [name];
  return pieces.flatMap((piece) => piece.split(/(?<=[a-z0-9])(?=[A-Z])/));
}
