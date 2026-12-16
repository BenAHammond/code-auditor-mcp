package data

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
)

// allIDs reads every project id a page at a time, each page starting after
// the last id of the one before.
func allIDs(ctx context.Context, db *sql.DB) ([]int64, error) {
	var ids []int64
	var lastID int64
	for {
		rows, err := db.QueryContext(ctx, "SELECT id FROM projects WHERE id > $1 ORDER BY id LIMIT $2", lastID, 500) // want-not: loop-query
		if err != nil {
			return nil, err
		}
		n := 0
		for rows.Next() {
			if err := rows.Scan(&lastID); err != nil {
				return nil, err
			}
			ids = append(ids, lastID)
			n++
		}
		rows.Close()
		if n < 500 {
			return ids, nil
		}
	}
}

// touchAll pages through projects and updates each one it read: the update
// runs once per row.
func touchAll(ctx context.Context, db *sql.DB) error {
	offset := 0
	for {
		rows, err := db.QueryContext(ctx, "SELECT id FROM projects ORDER BY id LIMIT 100 OFFSET $1", offset)
		if err != nil {
			return err
		}
		var page []int64
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				return err
			}
			page = append(page, id)
		}
		rows.Close()
		for _, id := range page {
			if _, err := db.ExecContext(ctx, "UPDATE projects SET touched = now() WHERE id = $1", id); err != nil { // want: loop-query
				return err
			}
		}
		if len(page) < 100 {
			return nil
		}
		offset += len(page)
	}
}

// timedPool measures how long a query waits for its connection.
type timedPool struct {
	pool *sql.DB
	conn *sql.Conn
}

// query runs a query on its own connection, retrying twice on a stale one.
func (q *timedPool) query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	for attempt := 0; ; attempt++ {
		conn, err := q.pool.Conn(ctx)
		if err != nil {
			return nil, err
		}
		q.conn = conn
		rows, err := conn.QueryContext(ctx, query, args...) // want-not: loop-query
		if errors.Is(err, driver.ErrBadConn) && attempt < 2 {
			_ = conn.Close()
			q.conn = nil
			continue
		}
		return rows, err
	}
}

// projectsByName looks each name up with a single-row query: a per-item
// lookup, whatever the loop shape.
func projectsByName(ctx context.Context, db *sql.DB, names []string) error {
	i := 0
	for i < len(names) {
		var id int64
		if err := db.QueryRowContext(ctx, "SELECT id FROM projects WHERE name = $1 LIMIT 1", names[i]).Scan(&id); err != nil { // want: loop-query
			return err
		}
		i++
	}
	return nil
}
