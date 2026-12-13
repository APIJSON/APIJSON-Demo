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

import apijson.orm.AbstractParser;
import apijson.orm.AbstractVerifier;
import apijson.orm.Parser;
import apijson.orm.Verifier;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;

/**安全校验器，校验请求参数、角色与权限等
 * 具体见 https://github.com/Tencent/APIJSON/issues/12
 * @author Lemon
 */
public class DemoVerifier extends AbstractVerifier<Long, JSONObject, JSONArray> {
	public static final String TAG = "DemoVerifier";

	@Override
	public Parser<Long, JSONObject, JSONArray> createParser() {
		return new DemoParser();
	}

	AbstractParser<Long, JSONObject, JSONArray> parser;
	@Override
	public AbstractParser<Long, JSONObject, JSONArray> getParser() {
		return parser;
	}

	@Override
	public Verifier<Long, JSONObject, JSONArray> setParser(AbstractParser<Long, JSONObject, JSONArray> parser) {
		this.parser = parser;
		return this;
	}

}
