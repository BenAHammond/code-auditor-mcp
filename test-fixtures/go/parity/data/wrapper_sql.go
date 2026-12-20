package data

import (
	"database/sql"
	"fmt"
	"log"
)

// chatDB is the chat store's handle.
var chatDB *sql.DB

// chatRows runs whatever SQL its caller hands it: a wrapper.
func chatRows(query string) (*sql.Rows, error) {
	return chatDB.Query(query)
}

// labelOf takes a string but runs no query: not a wrapper.
func labelOf(label string) string { return label }

// MessagesOf builds SQL from a caller's value and hands it to the wrapper.
func MessagesOf(userID string) (*sql.Rows, error) {
	query := fmt.Sprintf("SELECT id FROM messages WHERE user_id IS '%s'", userID) // want: sql-injection-risk
	return chatRows(query)
}

// MessagesNamed concatenates in the wrapper call itself.
func MessagesNamed(name string) (*sql.Rows, error) {
	return chatRows("SELECT id FROM messages WHERE name = '" + name + "'") // want: sql-injection-risk
}

// LatestMessages passes static SQL.
func LatestMessages() (*sql.Rows, error) {
	return chatRows("SELECT id FROM messages ORDER BY id DESC LIMIT 10") // want-not: sql-injection-risk
}

// RecentMessages fills only a %d verb.
func RecentMessages(n int) (*sql.Rows, error) {
	return chatRows(fmt.Sprintf("SELECT id FROM messages ORDER BY id DESC LIMIT %d", n)) // want-not: sql-injection-risk
}

// Describe logs and labels SQL-looking text; neither call runs it.
func Describe(id string) string {
	log.Printf("SELECT id FROM messages WHERE id = '%s'", id) // no-candidate: sql-injection-risk
	return labelOf("SELECT id FROM messages WHERE id = '" + id + "'") // no-candidate: sql-injection-risk
}
