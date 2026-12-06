import { parseDocument } from 'yaml'

// Reads one YAML text of a definition.
export function readYaml(text: string): unknown {
  // Why `core`: a `%YAML 1.1` directive would otherwise switch to the schema
  // of YAML 1.1, in which `yes` and `on` are true.
  return parseDocument(text, { schema: 'core', version: '1.2' }).toJS()
}
