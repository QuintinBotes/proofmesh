// The house decorator for personal data, named in .proofmesh/pii.yaml.
export function Pii(): (target: object, key: string) => void {
  return () => {}
}
