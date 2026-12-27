/**
 * Shell scripts and the templates' Compose files imported as text (`with { type: "text" }`),
 * which the bundle carries.
 */
declare module "*.sh" {
  const text: string;
  export default text;
}

declare module "*.yml" {
  const text: string;
  export default text;
}
