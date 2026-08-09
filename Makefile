.PHONY: docker

IMAGE ?= git.adfastltda.com.br/adfastltda/9router
PLATFORMS ?= linux/amd64,linux/arm64
VERSION := $(shell cat VERSION)

docker: ## Build and push multi-arch image (platforms in parallel)
	@echo "$(BLUE)Building 9router Docker image...$(NC)"
	docker buildx build --platform $(PLATFORMS) --push -t $(IMAGE):$(VERSION) -t $(IMAGE):latest . --cache-to type=local,dest=./cache

docker-clean-cache: ## Clean the cache directory
	rm -rf ./cache