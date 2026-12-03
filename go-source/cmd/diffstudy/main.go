package main

import "diffstudy-go/internal/cli"

func main() {
	if err := cli.Execute(); err != nil {
		cli.PrintErrAndExit(err)
	}
}
