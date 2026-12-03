package com.orderly.host.api;

import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import static org.assertj.core.api.Assertions.assertThat;

class BrowserMutationOriginFilterTest {

    @Test
    void requiresTheExactBrowserOriginForWrites() throws Exception {
        var filter = new BrowserMutationOriginFilter();
        var sibling = new MockHttpServletRequest("POST", "/api/modules/module_example/settings/reset");
        sibling.setServerName("127.0.0.1");
        sibling.setServerPort(8080);
        sibling.addHeader("Origin", "http://127.0.0.1:18081");
        sibling.addHeader("Sec-Fetch-Site", "same-site");
        var response = new MockHttpServletResponse();
        var chain = new MockFilterChain();
        filter.doFilter(sibling, response, chain);
        assertThat(response.getStatus()).isEqualTo(403);
        assertThat(chain.getRequest()).isNull();

        var parameterized = new MockHttpServletRequest("POST", "/api;variant=1/modules/module_example/settings/reset");
        parameterized.setServerName("127.0.0.1");
        parameterized.setServerPort(8080);
        parameterized.addHeader("Origin", "http://127.0.0.1:18081");
        var parameterizedResponse = new MockHttpServletResponse();
        filter.doFilter(parameterized, parameterizedResponse, new MockFilterChain());
        assertThat(parameterizedResponse.getStatus()).isEqualTo(403);

        var same = new MockHttpServletRequest("POST", "/api/modules/module_example/settings/reset");
        same.setServerName("127.0.0.1");
        same.setServerPort(8080);
        same.addHeader("Origin", "http://127.0.0.1:8080");
        same.addHeader("Sec-Fetch-Site", "same-origin");
        filter.doFilter(same, new MockHttpServletResponse(), chain);
        assertThat(chain.getRequest()).isSameAs(same);
    }
}
