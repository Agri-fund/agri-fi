# Multi-Architecture Container Images

Pull a staged image by tag and verify its AMD64/ARM64 manifest:

```bash
docker pull ghcr.io/agri-fund/agri-fi-backend:<tag>
docker buildx imagetools inspect ghcr.io/agri-fund/agri-fi-backend:<tag>
docker pull ghcr.io/agri-fund/agri-fi-frontend:<tag>
docker buildx imagetools inspect ghcr.io/agri-fund/agri-fi-frontend:<tag>
```
