declare module "ssf" {
  const SSF: { format(fmt: string | number, v: unknown, opts?: { date1904?: boolean }): string };
  export default SSF;
}
declare module "pdfjs-dist/legacy/build/pdf.mjs" { export * from "pdfjs-dist"; }
