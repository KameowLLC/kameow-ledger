// wrangler.jsonc 的 rules 把 .md 以文字匯入
declare module "*.md" {
  const text: string;
  export default text;
}
