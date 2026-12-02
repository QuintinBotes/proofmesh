// Minimal stand-ins for the ASP.NET Core types the rules match, so the fixture needs no framework reference.
using System;

namespace Microsoft.AspNetCore.Mvc
{
    [AttributeUsage(AttributeTargets.Class, Inherited = true)]
    public class ControllerAttribute : Attribute { }

    public class ApiControllerAttribute : ControllerAttribute { }

    public class RouteAttribute : Attribute
    {
        public RouteAttribute(string template) { }
    }

    public class HttpGetAttribute : Routing.HttpMethodAttribute
    {
        public HttpGetAttribute(string template) : base(template) { }
    }

    public class HttpPostAttribute : Routing.HttpMethodAttribute
    {
        public HttpPostAttribute(string template) : base(template) { }
    }

    [Controller]
    public abstract class ControllerBase { }
}

namespace Microsoft.AspNetCore.Mvc.Routing
{
    public abstract class HttpMethodAttribute : Attribute
    {
        protected HttpMethodAttribute(string? template) { }
    }
}
