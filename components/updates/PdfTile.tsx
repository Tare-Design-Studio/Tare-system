// Stands in for a thumbnail: a PDF cannot be shown in an <img>.
export function PdfTile({ size }: { size?: number }) {
  return (
    <span
      style={{
        width: size ?? "100%", height: size ?? "100%", borderRadius: size ? 10 : 0,
        display: "flex", alignItems: "center", justifyContent: "center",
        background: "var(--bg-2)", border: size ? "1px solid var(--color-line)" : "none",
        color: "var(--color-ink)", fontSize: 12, fontWeight: 700,
      }}
    >
      PDF
    </span>
  );
}
