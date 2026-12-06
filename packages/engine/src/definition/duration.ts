import { Effect, Schema, SchemaGetter, SchemaIssue } from 'effect'

// A span of time in milliseconds: the form of every duration after parsing.
// Why not `Duration`: that is a module of Effect.
export const Milliseconds = Schema.Int.pipe(Schema.brand('Milliseconds'))
export type Milliseconds = typeof Milliseconds.Type

const units = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
} as const

// Why the `u` flag: without it the published JSON Schema loses the pattern.
const durationPattern = /^([1-9][0-9]*)(ms|s|m|h|d)$/u

const durationMessage =
  'a duration is a whole number and a unit (ms, s, m, h or d), such as 45m'

// Reads a duration such as `45m` to milliseconds. A text that is no
// duration, or one too long to count in milliseconds, gives nothing.
export function parseDuration(text: string): Milliseconds | undefined {
  const match = durationPattern.exec(text)
  if (match === null) return undefined
  const [, amount, unit] = match
  const milliseconds = Number(amount) * units[unit as keyof typeof units]
  return Number.isSafeInteger(milliseconds)
    ? (milliseconds as Milliseconds)
    : undefined
}

// Writes milliseconds as a duration in the largest unit that counts them
// whole, such as `30m`, for a text that names a default.
export function durationText(milliseconds: Milliseconds): string {
  const [unit, size] =
    Object.entries(units)
      .sort(([, a], [, b]) => b - a)
      .find(([, size]) => milliseconds % size === 0) ?? []
  return unit === undefined || size === undefined
    ? `${milliseconds}ms`
    : `${milliseconds / size}${unit}`
}

// A duration as an author writes it, decoded to milliseconds. A value that
// is not text gets the same message as text that is no duration.
export const DurationText = Schema.String.annotate({
  message: durationMessage,
})
  .check(Schema.isPattern(durationPattern, { message: durationMessage }))
  .pipe(
    Schema.decodeTo(Milliseconds, {
      decode: SchemaGetter.transformEffect((text: string) => {
        const milliseconds = parseDuration(text)
        return milliseconds === undefined
          ? Effect.fail(
              new SchemaIssue.InvalidValue({ message: durationMessage }, text),
            )
          : Effect.succeed(milliseconds)
      }),
      encode: SchemaGetter.transform(
        (milliseconds: number) => `${milliseconds}ms`,
      ),
    }),
  )
