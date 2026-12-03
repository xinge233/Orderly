package com.orderly.host.api;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.Set;

/** Keeps browser-originated writes scoped to the local host that served the page. */
@Component
public class BrowserMutationOriginFilter extends OncePerRequestFilter {

    private static final Set<String> READ_METHODS = Set.of("GET", "HEAD", "OPTIONS");

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return READ_METHODS.contains(request.getMethod());
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String origin = request.getHeader("Origin");
        String site = request.getHeader("Sec-Fetch-Site");
        int defaultPort = "https".equals(request.getScheme()) ? 443 : 80;
        String expected = request.getScheme() + "://" + request.getServerName()
                + (request.getServerPort() == defaultPort ? "" : ":" + request.getServerPort());
        if ((origin != null && !expected.equalsIgnoreCase(origin))
                || "cross-site".equals(site) || "same-site".equals(site)) {
            response.setStatus(HttpServletResponse.SC_FORBIDDEN);
            response.setContentType("application/json;charset=UTF-8");
            response.getWriter().write("{\"code\":\"BROWSER_WRITE_ORIGIN_MISMATCH\","
                    + "\"message\":\"浏览器写请求必须来自当前工作台。\"}");
            return;
        }
        chain.doFilter(request, response);
    }
}
