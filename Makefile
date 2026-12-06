.PHONY: run test benchmark serve docker-run clean

run:
	node src/cli.ts run

test:
	node --test tests/*.test.ts

benchmark:
	node src/cli.ts benchmark

serve:
	node src/cli.ts serve

docker-run:
	docker build -t yubi-voice-safety:1.0.0 .
	docker run --rm -p 8080:8080 yubi-voice-safety:1.0.0

clean:
	rm -rf artifacts/*.db artifacts/*.db-wal artifacts/*.db-shm artifacts/benchmark_report.json
