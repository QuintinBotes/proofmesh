class Router:
    def add_route(self, path, fn):
        return fn

    def route(self, path):
        def decorator(fn):
            self.add_route(path, fn)
            return fn

        return decorator

    def get(self, path):
        return self.route(path)


router = Router()


@router.get("/items")
def items():
    return []
