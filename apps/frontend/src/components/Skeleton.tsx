export function TableSkeleton({
  columns,
  rows = 4,
  avatarColumn = false,
}: {
  columns: number
  rows?: number
  avatarColumn?: boolean
}) {
  return (
    <>
      {Array.from({ length: rows }, (_, row) => (
        <tr key={row} aria-hidden="true">
          {Array.from({ length: columns }, (_, column) => (
            <td key={column}>
              {avatarColumn && column === 0 ? (
                <span className="skeleton-person">
                  <span className="skeleton skeleton-avatar" />
                  <span className="skeleton skeleton-line" />
                </span>
              ) : (
                <span className="skeleton skeleton-line" />
              )}
            </td>
          ))}
        </tr>
      ))}
    </>
  )
}

export function ListSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-hidden="true">
      {Array.from({ length: rows }, (_, row) => (
        <div key={row} className="skeleton-row">
          <span className="skeleton skeleton-avatar" />
          <span className="skeleton-lines">
            <span className="skeleton skeleton-line" />
            <span className="skeleton skeleton-line skeleton-line-short" />
          </span>
        </div>
      ))}
    </div>
  )
}
