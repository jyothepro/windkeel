export function OwnedPaths({ paths }: { paths: readonly string[] }) {
  return (
    <p className="console-meta" style={{ margin: 0, overflowWrap: "anywhere" }} data-owned-paths>
      Owns{" "}
      {paths.map((path, i) => (
        <span key={path}>
          {i > 0 ? ", " : ""}
          <span className="oq-mono">{path}</span>
        </span>
      ))}
    </p>
  );
}
