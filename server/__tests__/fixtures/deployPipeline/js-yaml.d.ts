// Minimal typing for the YAML parser the pipeline tests read workflow files
// with (already installed as part of the API documentation tooling).
declare module 'js-yaml' {
  export function load(source: string): unknown;
  const api: { load(source: string): unknown };
  export default api;
}
