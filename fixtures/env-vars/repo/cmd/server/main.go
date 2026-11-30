package main

import "os"

func databaseURL() string {
	return os.Getenv("DATABASE_URL")
}

func main() {
	_ = databaseURL()
}
