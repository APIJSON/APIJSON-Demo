/*Copyright ©2025 APIJSON(https://github.com/APIJSON)

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.*/

package apijson.demo;

import apijson.JSONParser;
import apijson.Log;
import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import java.util.List;
import java.util.Map;


/**
 * Demo SpringBoot Application 主应用程序启动类
 * 右键这个类 > Run As > Java Application
 * 具体见 SpringBoot 文档
 * https://www.springcloud.cc/spring-boot.html#using-boot-locating-the-main-class
 *
 * @author Lemon
 */
@Configuration
@SpringBootApplication
@EnableConfigurationProperties
public class DemoApplication {

  public static void main(String[] args) throws Exception {
    SpringApplication app = new SpringApplication(DemoApplication.class);
    app.setDefaultProperties(Map.of("server.port", 8080));
    app.run(args);

    Log.DEBUG = true; // TODO 上线前改为 false
    System.out.println("官方网站： http://apijson.cn");
    System.out.println("设计规范： https://github.com/Tencent/APIJSON/blob/master/Document.md#3");
    System.out.println("测试链接： http://apijson.cn/api?type=JSON&url=http://localhost:8080/get");
    System.out.println("\n\n<<<<<<<<<<<<<<<<<<<<<<<<< APIJSON 启动完成，试试调用零代码万能通用 API 吧 ^_^ >>>>>>>>>>>>>>>>>>>>>>>>\n");
  }


  // 支持 APIAuto 中 JavaScript 代码跨域请求
  @Bean
  public WebMvcConfigurer corsConfig() {
    return new WebMvcConfigurer() {
      @Override
      public void addCorsMappings(CorsRegistry registry) {
        registry.addMapping("/**")
          .allowedOriginPatterns("*")
          .allowedMethods("*")
          .allowCredentials(true)
          .maxAge(3600);
      }
    };
  }

  static {
    apijson.JSON.DEFAULT_JSON_PARSER = new JSONParser<>() {
      @Override
      public JSONObject createJSONObject() {
        return new JSONObject();
      }

      @Override
      public JSONArray createJSONArray() {
        return new JSONArray();
      }

      @Override
      public String toJSONString(Object obj, boolean format) {
        if (obj instanceof String) {
          if (! format) {
            return (String) obj;
          }

          obj = JSON.parseObject((String) obj);
        }

        if (format) {
          return JSON.toJSONString(obj, JSONWriter.Feature.PrettyFormat);
        }

        return JSON.toJSONString(obj);
      }

      @Override
      public Object parse(Object json) {
        return JSON.parse(toJSONString(json));
      }

      @Override
      public JSONObject parseObject(Object json) {
        return JSON.parseObject(toJSONString(json));
      }

      @Override
      public <T> T parseObject(Object json, Class<T> clazz) {
        return JSON.parseObject(toJSONString(json), clazz);
      }

      @Override
      public JSONArray parseArray(Object json) {
        return JSON.parseArray(toJSONString(json));
      }

      @Override
      public <T> List<T> parseArray(Object json, Class<T> clazz) {
        return JSON.parseArray(toJSONString(json), clazz);
      }
    };
  }


}
