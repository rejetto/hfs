# For plugin makers

If the information you are searching for is not in this document, [feel free to ask](https://github.com/rejetto/hfs/discussions). 

A plugin for HFS is a folder that contains a `plugin.js` file. To install a plugin you just copy the folder into the `plugins` folder.
You will find `plugins` folder near `config.yaml`, and then in `USER_FOLDER/.hfs` for Linux and macOS, or near `hfs.exe` on Windows. 

Plugins can be hot-swapped, and to some extent can be edited without restarting the server.

Normally you'll have a plugin that's a theme, and another that's a firewall,
but nothing is preventing a single plugin from doing both tasks.

## Development environment

The simplest way to develop is to create your folder inside the `.hfs/plugins` folder, and work there.
Each time you make a change, you'll see it reflected in the running server.
This is probably the easiest form to start with.

A neater way is to keep it both in the form of github repo and installed plugin.
If you want to do so, have a folder with your github repo in it, *outside* your `.hfs` folder.
As you'll see in the [Publish your plugin](#publish-your-plugin) section, you should keep your files inside the `dist` subfolder.
Then you'll need to link the `dist` folder inside the `plugins` folder.
If you go in your `.hfs/plugins` folder on linux and mac, and enter

    ln -s /PATH_TO_YOUR_REPO/dist MY_PLUGIN_NAME

On Windows, the command would be something like

    mklink /d C:\path\to\hfs\plugins\my_plugin C:\my_code\my_plugin\dist

You'll install your repo so that you can edit the sources and see effects in real-time.
This allows you to continue editing your repo and be ready to commit changes.

## Backend / Frontend

plugins can have a part running in the backend (the server) and a part running in the frontend (the browser).
Frontend files reside in the "public" folder, while all the rest is backend.

## System icons

HFS defines "system icons" that are used in the frontend, like the icon for the login.
They can be customized by creating a folder called "icons" and putting an image file for each icon to be customized;
the filename (excluding extension) will match one of the list: 
*login, user, filter, search, search_off, close, error, stop, options, archive, logout, home, parent, folder, file, 
spinner, password, download, upload, reload, lock, admin, check, to_start, to_end, menu, list, play, pause, edit, zoom, 
delete, comment, link, info, cut, paste, copy, shuffle, repeat, success, warning, audio, video, image, cancel, total*.

For example, put a file "login.png" into "icons" to customize that icon. Stadard web file formats are supported. 

If the list above becomes outdated, you can always find an updated version at https://github.com/rejetto/hfs/blob/main/frontend/src/sysIcons.ts.

## Definitions

In this document we define some types using pseudo-typescript syntax.
We use some predefined types for brevity:

`Promisable<Type> = Type | Promise<Type>` where Type can be wrapped in a promise or not (direct).
When this is used for the return type, the function *can* be async.

`Functionable<Type, Arguments> = Type | ((...args: Arguments) => Type)` where Type can be returned by a function or not (direct).

## Exported object

`plugin.js` is a javascript module (executed by Node.js), and its main way to communicate with HFS is by exporting things.
For example, it can define its description like this 
```js
exports.description = "I'm a nice plugin"
```

The set of things exported goes by the name "exported object".

### init

A plugin can define an `init` function like this:
```js
exports.init = function(api) {
  return { frontend_css: 'mystyle.css' }  
}
```

The init function is called by HFS when the module is loaded and should return an object with more things to
add/merge to the exported object. In the example above we are asking a css file to be loaded in the frontend.
Since it's a basic example, you could have simply defined it like this:
```js
exports.frontend_css = 'mystyle.css'
```
but in more complex cases you'll need to go through the `init`.
If you need to access the API you must use `init`, since that's the only place where it is found, otherwise you
can just use `exports`. The parameter `api` of the init is an object containing useful things [we'll see later](#api-object).

Let's first look at the things you can export:

## Things a plugin can export

All the following properties are optional unless otherwise specified.

### How to write fields marked *[STATIC JSON]*

These fields are **statically parsed from source code** (for plugin discovery/update checks), so treat them as JSON literals, not generic JavaScript.

- Use double quotes for strings and for object keys.
- Do not use single quotes, template strings, variables, function calls, comments, or trailing commas.
- Keep these values in the form `exports.<field> = <valid JSON literal>` (not returned from `init`).

Examples:

```js
// valid
exports.description = "My plugin"
exports.repo = "user/repo"
exports.preview = ["https://example.com/p1.png", "https://example.com/p2.png"]
exports.depend = [{ "repo": "rejetto/file-icons", "version": 1 }]

// invalid for fields marked *[STATIC JSON]* in this doc
exports.description = 'My plugin'           // single quotes
exports.repo = SOME_VAR                     // variable
exports.preview = getPreviewList()          // function call
exports.depend = [{ repo: "x", version: 1 }] // non-JSON object key
```

### The actual list

- `description: string` try to explain what this plugin is for. *[STATIC JSON]*
- `version: number` use progressive numbers to distinguish each release
- `versionRequired: string | [min:string,max:string]` supported HFS version(s). *[STATIC JSON]*
  A single string sets the minimum, for example `exports.versionRequired = "3.4.0-beta3"`.
  An array sets inclusive min/max versions, for example `exports.versionRequired = ["3.3.0", "3.4.0-beta3"]`.
  Set a maximum only if you know your plugin is incompatible with later releases.
  Numbered prereleases are ordered before the corresponding stable release (`3.4.0-beta3` < `3.4.0-beta4` < `3.4.0`).
  Declare at least one of `versionRequired` and `apiRequired`. If both are present, both requirements must be satisfied.
  For now, plugins that must remain available to HFS 3.3 and earlier should declare both fields on the default branch.
  Those releases ignore `versionRequired` and do not inspect `api*` fallback branches when `apiRequired` is absent.
- `apiRequired: number | [min:number,max:number]` declare API version(s) for which the plugin is designed. *[STATIC JSON]*
  A single number represents the minimum required version; an array of two defines the min/max supported versions.
  Refer to the [API version history](#api-version-history) to find the correct number for your case.
  Set a maximum version only if you know your plugin is incompatible with later releases.

  Backward compatibility is standard, with rare exceptions. Most breaking changes affecting plugins occur when relying
  on undocumented features, particularly via `api.require`. If your plugin becomes incompatible with a new HFS version:  
  - If you don't want to release an update: you can push a commit to modify `apiRequired` and specify a maximum version.
  - If you release a new version to fix the issue:
      - You DO NOT to set a *max* version.
      - Only if your update broke the compatibility with the previous HFS version:
        - You MUST update `apiRequired` to the current API version
          (found at the end of this document).
        - You MAY create a branch from the previous commit and name it `api12.8` (where 12.8 is your previous *apiRequired*).
          This optional step enables users of older versions of HFS to still install your plugin. 
- `isTheme: boolean | "light" | "dark"` set true if this is a theme that's not supposed to work together with other themes. 
  Running a theme will cause other themes to be stopped. Missing this, HFS will check if the name of the plugin ends with `-theme`.
  Special values "light" and "dark" to declare whether the theme is (for example) dark and forces HFS to use dark-theme as a base.   
- `preview: string | string[]` one or more URLs to images you want to show before your plugin is downloaded. *[STATIC JSON]* 
- `depend: { repo: string, version: number }[]` declare what other plugins this depends on. *[STATIC JSON]*
- `beforePlugin: string` control the order this plugin is executed relative to another, identified by its runtime id or declared repo
- `afterPlugin: string` control the order this plugin is executed relative to another, identified by its runtime id or declared repo
- `repo: string | object` pointer to a GitHub repo where this plugin is hosted. *[STATIC JSON]*
    - the string form is for GitHub repos. This is optional, as HFS will automatically set this at installation time.
      Example: "rejetto/file-icons"
    - the object form will point to other custom repo. Object properties:
        - `web: string` link to a web page
        - `main: string` link to the plugin.js (can be relative to `web`)
        - `zip: string` link to the zip with the whole plugin (can be relative to `web`)
        - `zipRoot: string` optional, in case the plugin in the zip is inside a folder

      Example:
      ```
      { 
        "web": "https://github.com/rejetto/file-icons", 
        "zip": "/archive/refs/heads/main.zip",
        "zipRoot": "file-icons-main/dist", 
        "main": "https://raw.githubusercontent.com/rejetto/file-icons/main/dist/plugin.js" 
      }
      ```
      Note that in this example we are pointing to a github repo just for clarity. You are not supposed to use this
      complicated object form to link github, use the string form.
      Plugins with custom repos are not included in search results, but the update feature will still work.
- `changelog: { version: number, message: string }[]` the UI will show only entries with version greater than currently installed.
  You can use `md` syntax inside the message. *[STATIC JSON]*
- `init: (api: object) => (void | object | function)` described in the previous section. If an object is returned, 
  it will be merged with other "exported" properties described in this section, so you can return `{ unload }` for example.
  If you return a function, this is just a shorter way to return the `unload`.
- `frontend_css: string | string[]` path to one or more css files that you want the frontend to load. These are to be placed in the `public` folder (refer below).
- `disableDefaultStyle: boolean` prevents the default frontend style from being applied. Default is false.
  You can also include external files, by entering a full URL. Multiple files can be specified as `['file1.css', 'file2.css']`.  
- `frontend_js: string | string[]` path to one or more js files that you want the frontend to load. These are to be placed in the `public` folder (refer below).
  You can also include external files, by entering a full URL.
- `admin_js: string | string[]` JavaScript files for Admin, under `public`, or full URLs. See [Admin GUI API](#admin-gui-api).
- `admin_css: string | string[]` CSS files for Admin, under `public`, or full URLs.
- `middleware: (Context) => Promisable<void | function>` a function that will be used as middleware: use this to interfere with http activity.
  E.g.:
  ```js
  exports.middleware = ctx => {
    ctx.body = "You are in the wrong place"
    ctx.status = 404
  }
  ```
  To interrupt other middlewares on this http request, call `ctx.stop()`.
  Exceptions thrown by plugin middleware are logged but do not automatically stop request processing.
  To deny a request, set the response status/body and call `ctx.stop()`; do not rely on throwing an exception.
  If you want to execute something in the "upstream" of middlewares, return a function.
  Upstream you can access the response calculated by HFS and other middlewares, so you'll find both the status and body set.
  See more at https://github.com/rejetto/hfs/wiki/Middlewares .
  You can read more in [the ctx object](#the-ctx-object) section.

- `unload: function` called when unloading a plugin. This is a good place for example to clearInterval().
- `onDirEntry: ({ entry: DirEntryBackend, listUri: string, ctx, node: VfsNode  }) => Promisable<void | false>` 
  legacy callback for compatibility. For new plugins prefer the backend event `dirEntry`, so all plugin hooks follow the same event-based DX.
  You can manipulate the record that will be sent to the frontend (`entry`), or return false to exclude this entry from the results.

- `config: Functionable<{ [key]: FieldDescriptor }, values:object>` declare a set of admin-configurable values owned by the plugin
  that will be displayed inside Admin-panel for change. Each property is identified by its key,
  and the descriptor is another object with options about the field. 

  Eg: you want a `message` text. You add this to your `plugin.js`:
  ```js
  exports.config = { message: {} }
  ``` 
  This will produce a configuration form in the admin-panel.
  Once the admin has customized the value, the latter will be saved in the main config file, under the `plugins_config` property.
    ```yaml
    plugins_config:
      name_of_the_plugin:
        message: Hi there!
    ```

  When necessary your plugin will read its value using `api.getConfig('message')` in the backend, 
  or `HFS.getPluginConfig('message')` in the frontend, but the latter must be enabled using the `frontend` flag in the config.
  To handle more complex cases, you can pass a function to `config` instead of an object. The function will receive a parameter `values`.
  If any of your config contains sensitive information, ensure the name ends with `password`, or it starts with `_`.
  This way HFS will remove it when the user clicks "export without passwords".
  
- `configDialog: DialogOptions` object to override dialog options. Please refer to sources for details.
- `onFrontendConfig: (config: object) => (void | object)` manipulate config values exposed to frontend.
- `customHtml: object | () => object` return custom-html sections programmatically.
  Each key is a section name, the value is the html (or js, or css). Refer to https://github.com/rejetto/hfs/wiki/Customization:-HTML-sections
- `customRest: { [name]: (parameters: object, ctx) => any }` declare backend functions to be called by frontend with `HFS.customRestCall`.
  An unqualified name automatically targets the plugin making the call.
  Use `<plugin>:<name>` only to target another plugin. The plugin selector can be its declared
  repository (`rejetto/hfs-notifier`) or its runtime folder id. Prefer the repository
  for stable cross-plugin calls. Duplicate repository selectors return HTTP 409.
  E.g. 
  ```js
  exports.customRest = {
    myCommand({ text }) { console.log(text) }
  }
  // call the current plugin without knowing its installation folder
  HFS.customRestCall('myCommand', { text: 'hello' })
  // another plugin can target it independently of its installation folder
  HFS.customRestCall('owner/hfs-my-plugin:myCommand', { text: 'hello' })
  ```
- `customApi: { [name]: (parameters) => any }` declare functions to be called by other plugins (only backend, not frontend) using `api.customApiCall` (documented below) 

### FieldDescriptor

A FieldDescriptor is an object and can be empty. Currently, these optional properties are supported:
- `type: 'string' | 'password' | 'number' | 'boolean' | 'select' | 'multiselect' | 'real_path' | 'vfs_path' | 'array' | 'username' | 'color' | 'date_time' | 'show_html'` . Default is `string`.
- `label: string` what name to display next to the field. Default is based on `key`.
- `defaultValue: any` value to be used when nothing is set. Default is undefined.
- `helperText: string` extra text printed next to the field.
- `showIf: (values: object) => boolean` only show this field if the function returns truthy. 
  Must not reference variables of the outer scope. [See example](https://github.com/rejetto/rich-folder/blob/main/dist/plugin.js).
- `frontend: boolean` expose this setting on the frontend, so that javascript can access it 
  using `HFS.getPluginConfig()[CONFIG_KEY]` but also css can access it as `var(--PLUGIN_NAME-CONFIG_KEY)`.
  Hint: if you need to use a numeric config in CSS but you need to add a unit (like `em`),
  the trick is to use something like this `calc(var(--plugin-something) * 1em)`.
- `getError: (value: any, { values: object, fields: object }) => (boolean | string)` a validator for the field. 
  Return false if value is valid, true for generic error, or a string for specific error.

Based on `type`, other properties are supported:
- `string` simple text field. Spaces at the start/end are automatically removed.
    - `multiline: boolean`. Default is `false`.
    - `required: boolean`. Default is `false`.
    - `inputProps: object` attributes forwarded to the HTML input.
- `password` masked text field. Password fields inside an `array` are omitted from its table.
- `number`
    - `min: number`
    - `max: number`
- `select`
    - `options: { [label]: AnyJsonValue }`
- `multiselect` it's like `select` but its result is an array of values.
- `array` list of objects
    - `fields`: an object of `FieldDescriptor`s, i.e. same format as `config`.
      This field will be use for both the configuration of the grid's column, and the form's field.
      Other than properties of `FieldDescriptor` you get these extra properties:
        - `$column`: where you can put all the properties you want specifically to be set on the [grid's column](https://mui.com/x/api/data-grid/grid-col-def/).
        - `$hideUnder: 'xs' | 'sm' | 'md' | 'lg' | 'xl' | number | true`: hide the column from the table when the table is narrower
          than the given breakpoint or pixel width, or always if you use `true`. The field remains available in the edit form.
        - `$width`: a shortcut property that can substitute `$column: { width }` or `$column: { flex }`.
          By default, a column gets flex:1 unless you specify $width. A value of 8 and higher is considered width's pixels,
          while lower are flex-values.
- `real_path` path to server disk
    - `files: boolean` allow to select a file. Default is `true`.
    - `folders: boolean` allow to select a folder. Default is `false`.
    - `defaultPath: string` what path to start from if no value is set. E.g. __dirname if you want to start with your plugin's folder.
    - `fileMask: string` restrict files that are displayed. E.g. `*.jpg|*.png`
- `vfs_path` path to VFS
    - `folders: boolean` set false to forbid selection of folders. Default is true.
    - `files: boolean | string` set force to forbid selection of files. If you set a string, it will be used as a file-mask. 
       E.g. `*.jpg|*.png` Default is true.
    Note: the path you configure inside the admin-panel may differ to what the frontend sees, because:
    - a "root" is applied to the specific host/domain;
    - a reverse-proxy may add something in front.
    For this reason, if your config is marked with `frontend: true`, the value that will be actually sent to the frontend may be adjusted if necessary.  
- `username`
    - `groups: undefined | boolean` true if you want only groups, false if you want only users. Default is undefined.
    - `multiple: boolean` if you set this to true, the field will allow the selection of multiple accounts, 
      and the resulting value will be an array of strings, instead of a string. Default is false.
- `date_time` a string in the form yyyy-mm-ddThh:mm:ss.cccZ 
- `net_mask` a string
- `show_html` not a real field, but let you display some static content
    - `html: string` HTML code to display.

## Plugin search (API 14, development builds)

`api.registerSearch({ label, labelKey?, prepare })` registers one search provider for the current plugin.
Check that the function exists: older builds also report API 14. Registration is automatically
removed on unload and is shared by `get_file_list` and folder ZIP search.

`prepare(value, ctx)` validates the plugin's JSON value once per request and returns a function
`async node => boolean | undefined`. Return `true` to include the entry, `false` to exclude it,
or `undefined` when the required data is unavailable. Unknown data excludes the entry and adds
the plugin id to the listing's `searchIncomplete` property. Throw `ApiError` for invalid criteria;
plugin errors must not silently become unfiltered searches. Providers must enforce permissions
appropriate to their data, including `can_read` when matching file contents or content-derived data.

Requests carry `searchPlugins`, a JSON object keyed by runtime plugin id. An active plugin filter
enables recursive search even without a name filter; it is applied before offset/limit.
ZIPs use the same predicate and can contain only the matches currently available.

For readable URLs, string criteria are written as `searchPlugin.<plugin-id>=<value>`, for example
`?searchPlugin.hash-search=sha512/123`. The plugin owns that string format: its search component passes
the string to `onChange`, restores it from `value`, and its backend `prepare` validates and decodes it.
No additional serialization callbacks are required. Objects and other JSON values remain in `searchPlugins`.
Both formats work in listing APIs and ZIP requests, and may be combined for different plugins.
If both formats specify the same plugin, `searchPlugin.<plugin-id>` takes precedence. The previous `pluginSearch` and `ps.<plugin-id>` names remain accepted; the new names take precedence.

The listing exposes `searchFields: { id, label, labelKey? }[]`. Labels are displayed literally unless
the provider supplies an optional `labelKey`, for example `{ label: "Media tags", labelKey: "mediaTags_label", prepare }`.
HFS translates that key using the loaded dictionaries, with `label` as the fallback when no translation is available.
Use a plugin-specific key to avoid collisions. The same label is used in the field and the search summary.
By default each provider gets a text input.
A frontend script may replace it with a React component:

```js
HFS.onEvent('searchFields:', ({ value, onChange }) =>
    HFS.h(MySearchFields, { value, onChange }))
```

Call `onChange(jsonValue)` to set the plugin's criterion and `onChange(undefined)` to clear it.
HFS preserves it in the URL, the search dialog and the ZIP link. Components may use hooks for
notifications and progress; subscriptions must be closed on unmount. A short text summary of
active providers and an explicit warning identify partial results.

`api.onDirectoryCache(({ path, entries }) => void)` subscribes to completed physical directory
snapshots and immediately replays snapshots already held by the cache. Each entry contains
`name`, `stats`, `hidden` and `isLink`. Treat snapshots as read-only; queue expensive work instead
of doing it in the callback. The subscription is automatically removed on plugin unload.
The cache's watchers, aliases and scan scheduling remain managed by HFS. A snapshot does not
grant request-time VFS permissions, and missing/offline directories must not be interpreted as
proof that plugin data can be deleted. Caching is configured per VFS folder. A subscription may cover only some shared folders.

`HFS.createSha512()` lazily loads the existing SHA-512 library and returns an incremental hasher
with `update(ArrayBuffer | Uint8Array)` and `hex()`. It is available in the frontend without HTTPS.
Read large local files in chunks, yield to the browser between chunks and support cancellation.
This does not upload the selected file. Check for this function on older API-14 builds too.

## api object

The `api` object you get as parameter of the `init` contains the following:

- `getConfig(key?: string): any` get plugin's config value, described in `exports.config`.
  If key is not provided, an object with all keys is returned. 
  If it's an array/object, DON'T modify it to then use setConfig, as it won't persist. You should first clone it.  
  
- `setConfig(key: string, value: any)` set plugin's config value.

- `subscribeConfig(key: string | string[], callback: (value: any) => void): Unsubscriber`
  will immediately call `callback` with initial value, and then at each change.
  Passing an array of keys, the `value` parameter becomes an object with the specified keys and respective values.
  Will be automatically unsubscribed at plugin's unload.

- `getHfsConfig(key: string): any` similar to getConfig, but retrieves HFS' config instead.

- `log(...args)` print log in a standard form for plugins.

- `addBlock({ ip, expire?, comment?, disabled? }, merge?)` add a blocking rule on specified IP. You can use merge to
   append the IP to an existing rule (if any, otherwise is created). Eg: 
    ```js  
    // try to append to existing rule, by comment
    addBlock({ ip: '1.2.3.4' }, { comment: "banned by my plugin" }) 
    ```

- `Const: object` all constants of the `const.ts` file are exposed here. E.g. BUILD_TIMESTAMP, API_VERSION, etc.

- `getConnections(): Connections[]` retrieve current list of active connections.

- `getCurrentUsername(ctx: Context): string` an empty string if no user is logged in in the specified session, or its username otherwise.

- `storageDir: string` folder where a plugin is supposed to store run-time data. This folder is preserved during
  an update of the plugin, while the rest could be deleted.

- `events` this is the main events emitter used by HFS. These are backend-side events, not to be confused with frontend ones.
  It's not the standard EventEmitter class, but the API is mostly the same.

    - `events.on(name: string, listener: Callback): Callback`

      call your listener every time the event is emitted.
      The returned callback will unsubscribe the event.

    - `events.once(name: string, listener?: Callback): Promise<eventArguments>`

      when the event is emitted, your (optional) listener is called, and the returned promise is resolved.

- `require(module: string)` use this instead of standard `require` function to access modules already loaded by HFS. Example:
  ```js
  const { watchLoad } = api.require('./watchLoad')
  ```
  You *should* try to keep this kind of behavior at its minimum, as the name of sources and elements can change, and your
  plugin can become incompatible with future versions.
  If you need something for your plugin that's not covered by `api`, you can test it with this method, but you should
  then discuss it on the forum because an addition to `api` is your best option for making a future-proof plugin.

- `customApiCall(method: string, ...params): any[]` this will invoke other plugins if they define `method`
  exported inside `customApi: object`

- `openDb(filename: string, options): Promise<{ get, put, del, close, unlink, sublevel }>` LevelDB-like class for storage.
  The specified file name will be stored in the "storage" folder of the plugin, by default.
  DB is automatically closed when the plugin is unloaded. Refer to [dedicated documentation](https://www.npmjs.com/package/@rejetto/kvstorage) for details.

- `notifyClient(channel: string, eventName: string, data?: any)` send a message to those frontends that are on the same channel.

- `i18n(ctx: Context): Promise<{ t }>` if you need to translate messages inside http body, without the GUI, use this function  
  to instantiate translation for the language of the browser. You can then use the `t` function as documented in [dedicated section](Internationalization-i18n).  

- `ctxBelongsTo(ctx: Context, accounts: strings[]): boolean` check if the current username, or any group it belongs to,
  matches the provided accounts list. Backend counterpart of `HFS.userBelongsTo`.

- `setError(error: string)` set an error message that will be displayed in the admin-panel. Use an empty string to clear it.

- `misc` many functions and constants available in [misc.ts](https://github.com/rejetto/hfs/blob/main/src/misc.ts).
  These are not documented, probably never will, and are subject to change without notifications,
  but you can study the sources if you are interested in using them. It's just a shorter version of `api.require('./misc')`

- `getAccount(username: string): Account | undefined` retrieve an account object, or undefined of not found.
  The `Account` object has the following properties:
    `username: string` 
    `srp?: string` if this value is not present, then it's a group
    `belongs?: string[]` list of groups this account belongs to
    `ignore_limits?: boolean` don't apply limits to this account
    `disable_password_change?: boolean` don't allow password change
    `admin?: boolean` allow access to admin-panel
    `redirect?: string` redirect to this URL as soon as the user logs in
    `disabled?: boolean` forbid login
    `expire?: Date` account expiration date
    `days_to_live?: number` set expiration date (after this many days) automatically at next login 
    `allow_net?: string` allow login of this account only from this network mask
    `require_password_change?: boolean` ask user to change password at next login
    `plugin?: object` this can contain any information needed by plugins. It's free-form, but some fields are standard:
      - `id?: string` name of the plugin responsible for this account
      - `auth?: true` if the plugin is responsible for this authentication.
        It will cause HFS to fallback to `clearTextLogin`, and the plugin shall respond to its corresponding event. 

- `getAccounts(): string[]` retrieve list of all usernames

- `addAccount(username: string, properties: Partial<Account>, updateExisting=false): Promise<Account> | undefined`
  If username already exists, it will ignore the request and return undefined, unless you set `updateExisting` to true.  
 
- `delAccount(username: string): boolean` returns true if it succeeds. 

- `updateAccount(account: Account, changes: Partial<Account>)` apply specified changes.

- `renameAccount(from: string, to: string): boolean` returns true if it succeeds.

- `_` [lodash library](https://lodash.com/docs/)

- `setInterval`, `setTimeout` same as standard js functions, but will automatically cancel if the plugin is unloaded. 

- `registerPublicRoute(name: string, handler: (ctx) => any)` register a public GET/HEAD resource at
  `api.Const.PLUGINS_PUB_URI + api.id + '/' + name`. The name is a single filename using letters,
  digits, `_`, `-`, and dots (except as the first character). The handler sets the Koa response, for example
  `api.registerPublicRoute('description.xml', ctx => { ctx.type = 'xml'; ctx.body = xml })`.
  Use this for public protocol metadata that must work over HTTP even with `force_https` enabled.
  Access logging and IP/geographical filters still apply; host-root restrictions, HTTPS redirects, VFS permissions,
  and normal plugin middleware are bypassed. Do not serve private data or use the handler for actions that change state.
  Returns an unregister function; HFS also unregisters automatically on unload or failed initialization.

- `onServer(cb: (Server) => any)` execute your callback on every instance of Server created by HFS.
  It is the standard Node.js class, and it can be http or https. It can be instantiated multiple times.
  Since API 13.4, the callback can return a cleanup function. HFS calls registered cleanups when the plugin
  unloads (including reloads and failed initialization), before its `unload` hook. Cleanup functions may return
  promises; HFS waits for all of them and logs errors without skipping the other cleanups.
  The callback may also be async. Await `api.onServer(...)` during initialization to wait for callbacks on
  the current servers. Other return values are ignored. If a callback finishes after unloading has begun,
  HFS immediately runs its returned cleanup instead of registering it; unloading does not wait for pending callbacks.

  ```js
  exports.apiRequired = 13.4
  exports.init = async api => {
      await api.onServer(server => {
          server.on('upgrade', handleUpgrade)
          return () => server.removeListener('upgrade', handleUpgrade)
      })

      function handleUpgrade(req, socket, head) {
          // handle the connection
      }
  }
  ```

- `normalizeFilename(filename: string): string` HFS applies some normalization to files, and so should you.
  It's necessary when running on Mac and Windows, as they are case-insensitive.

- `ctxAdminAccess(ctx): boolean` check Admin access, including inherited account permissions, localhost access and network restrictions. Use this to protect plugin Admin endpoints.

## Admin GUI API

Declare `exports.admin_js` and/or `exports.admin_css`
with a filename or an array of filenames under the plugin's `public` directory,
just like `frontend_js` and `frontend_css`. Only the corresponding GUI loads them.
Full URLs and `beforePlugin`/`afterPlugin` loading order are supported.

Admin scripts run before the first GUI render, including before login. Files in
one plugin load sequentially; a failed file is reported in the browser console
and skips the remaining files of that plugin, while other plugins still load.
Do not put credentials or private configuration in these public files.
Admin loads, unloads and updates these assets at runtime when the plugin state changes.
Put top-level `let`, `const` and `class` declarations inside a block or IIFE so
the browser can evaluate the script again after a stop/start cycle.

The Admin `HFS` object exposes `h`, `React`, `t`, `state`, `useSnapState`,
`onEvent`, `emit`, `apiCall`, `customRestCall`, `dialogLib`, `getPluginKey`,
`getPluginPublic`, `getPluginConfig` and `loadScript`. Admin state and dialogs
belong to Admin; frontend-only helpers such as `Btn` are not available.
`getPluginConfig` exposes only fields declared with `frontend: true`, as in the
frontend, and therefore must never expose secrets.

`HFS.admin.components` provides `Alert`, `Box`, `Button`, `TextField`,
`Typography`, `Flex`, `Btn`, `IconBtn`, `BoolField`, `Form`, `StringField`,
`NumberField`, `SelectField` and `MultiSelectField` using Admin's React and theme.
Prefer HFS's fields and `Btn` for consistency with the built-in pages. Field
`onChange` receives the new value, rather than a DOM event. `StringField` normally
commits on blur or Enter; use `typing: true` to update on each keystroke.
`Btn` handles asynchronous actions, displaying progress and reporting errors.
The Admin and frontend components have different contracts; declare separate
scripts when their rendering differs.

When an event name passed to `HFS.onEvent` ends with `:`, HFS appends the current
runtime plugin id. Use this form for plugin-scoped events without depending on
the plugin's installation folder name.

`HFS.onEvent` subscriptions, plugin pages and plugin tabs are removed automatically
when the plugin stops or updates. If a script creates
other persistent effects, register their cleanup synchronously:

```js
'use strict'; {
    const timer = setInterval(refresh, 1000)
    HFS.onEvent('unload:', () => clearInterval(timer))
}
```

### Login extensions

`beforeLogin` and `beforeLoginSubmit` use the same output conventions as frontend
events. Return a React element (wrap a component with `HFS.h` to use React hooks)
or HTML. Named text inputs are collected into the login request, including SRP.
Username, password and the built-in session IP option remain controlled by HFS.
OTP verification and access permissions must be enforced by the backend.
Fields returned by these React hooks are submitted by their input `name`; their
local validation is not automatically registered with the surrounding `Form`.
For plugin-owned forms, use `Form` field descriptors to integrate validation.

```js
'use strict';{
    const { h } = HFS
    const { StringField } = HFS.admin.components
    HFS.onEvent('beforeLoginSubmit', () => h(OTPInput))
    function OTPInput() {
        const [otp, setOtp] = HFS.React.useState('')
        return h(StringField, {
            name: 'otp', label: "OTP", value: otp, onChange: setOtp,
            typing: true, autoComplete: 'one-time-code',
            inputProps: { inputMode: 'numeric' },
        })
    }
}
```

### Plugin options

Register `HFS.onEvent('pluginBeforeOptions:', callback)` to receive `{ values }`
when that plugin's Options dialog renders. The final `:` scopes the event to the
current runtime plugin id.
Return a React element synchronously to add controls above its configuration fields.
`values` includes current unsaved edits; the event does not save them.

### Plugin pages

Call `HFS.admin.addPage` synchronously while evaluating an Admin plugin script.
It registers both a page and its menu entry and returns its path, which is
`/plugins/<plugin-id>/<page-id>`. Page ids accept letters, digits, underscores
and hyphens and must be unique within the plugin. `icon` is optional.
It accepts a React component, including one supplied by the plugin.

```js
'use strict';{
    const { h } = HFS
    const { Box } = HFS.admin.components
    HFS.admin.addPage({
        id: 'sessions',
        label: "Sessions",
        icon: () => h('span', {}, "S"),
        component: SessionsPage,
    })
    function SessionsPage({ setTitleSide }) {
        setTitleSide(HFS.React.useMemo(() => h('span', {}, "3 online"), []))
        return h(Box, {}, "Plugin page content")
    }
}
```

Page components receive `setTitleSide(content, fullWidth?)`, as built-in pages
do. Call it with memoized content, because a new element would trigger another
render. Menu titles use `label`.
Pages are inside Admin's login gate; plugin backend endpoints must independently
check the permissions required for their operations. Navigate using links such
as `href: '#/plugins/<plugin-id>/sessions'`.

### Plugin tabs

Call `HFS.admin.addPluginsTab({ id, label, component })` or
`HFS.admin.addLogsTab({ id, label, component })` synchronously while evaluating
an Admin plugin script. Each adds a tab after the built-in tabs and returns its
path, `/plugins/<plugin-id>:<tab-id>` or `/logs/<plugin-id>:<tab-id>`. Use
`'#' + path` for links within Admin. Tab ids accept letters, digits, underscores
and hyphens and must be unique within the plugin on that page. `component` is a
React component.

When an active plugin tab is removed, Plugins falls back to Installed and Logs
falls back to Served. A plugin's Logs component supplies its own log data and
any download controls.

## Frontend JS

The following information applies to the frontend bundled with HFS.

Once your script is loaded into the frontend (via `frontend_js`, refer above), it will be executed as any other script in the browser.

To avoid conflicts with other plugins, we suggest to wrap all your code like this:
```js
'use strict';{
    // your code here
    console.log('hi')
}    
```

### HFS object

In frontend you will have access to the `HFS` object of the global scope, which has many properties:
- `onEvent` this is the main hook inside the frontend. Refer to dedicated section below.
- `apiCall(cmd: string, params?: object, options?: object): Promise<any>` request an [HTTP API](https://hfs-3.apidog.io/), 
  where `cmd` is the name and `params` are the respective parameters. Options are:
  - `timeout?: number | false` in seconds
  - `onResponse?: (res: Response, body: any) => any`
  - `method?: string`
  - `skipParse?: boolean`
  - `skipLog?: boolean`
  - `restUri?: string`
- `useApi(cmd: string | Falsy, params?: object, options?: object): object` hook form of `apiCall`.
  The returned object contains:
  - `data: any` result of the api
  - `error: any` in case the api resulted in an error
  - `reload: function` call it if you want to call the api again
  - `loading: boolean` true if the api is loading
  - `getData(): any` if you need to access to `data` inside closures, where it is stale if accessed directly
  - `setData(value: any)` if you need to overwrite `data`
  - `sub: function(callback)` if you need to subscribe for when the api is called again
- `reloadList()` cause the list of files to be reloaded
- `logout(): Promise` logout the current user  
- `prefixUrl: string` normally an empty string, it will be set in case a [reverse-proxy wants to mount HFS on a path](https://github.com/rejetto/hfs/wiki/Reverse-proxy).
- `state: StateObject` [object with many values in it](https://github.com/rejetto/hfs/blob/main/frontend/src/state.ts)
  - you'll find here some interesting values, like `username` and `loading`. 
- `watchState(key: string, callback, now?: boolean): function`
    - watch the `key` property of the state object above
    - `callback(newValue)` will be called at each change
    - pass `true` for the third parameter to also call the callback immediately, with current value 
    - use returned callback to stop watching
- `useSnapState(): StateObject` React hook version of the `state` object above 
- `React` whole React object, as for `require('react')` (JSX syntax is not supported here)
- `h` shortcut for React.createElement
- `t` [translator function](https://github.com/rejetto/hfs/blob/main/frontend/src/i18n.ts)
- `_` [lodash library](https://lodash.com/docs/)
- `toast(message: string | ReactElement, type: ToastType='info')`
    - show a brief message that doesn't steal focus
    - `ToastType = 'error' | 'warning' | 'info' | 'success'`
- `dialogLib` this exposes all functions available in [dialog.ts](https://github.com/rejetto/hfs/blob/main/frontend/src/dialog.ts), 
  for example alertDialog and newDialog. These are not documented yet, and subject to change without notification,
  but you can study the sources if you are interested in using them.
- `misc` many functions and constants available in [cross.ts](https://github.com/rejetto/hfs/blob/main/src/cross.ts). These are not documented, probably never will, and are subject to change without notifications, but you can study the sources if you are interested in using them.
- `navigate(uri: string)` opens a virtual path without reloading the page. HFS adds `prefixUrl` automatically, so use `HFS.navigate('/docs/')` even behind a reverse proxy.
- `emit(name: string, params?: object): any[]` use this to emit a custom event. Prefix name with your plugin name to avoid conflicts.
- `Icon: ReactComponent` Properties:
    - `name: string` refer to file `icons.ts` for names, but you can also enter an emoji instead.
- `iconBtn(icon: string, onClick: function, props?: any)` render a React Icon Button. For icons, refer to `Icon` component.
- `Btn: ReactComponent}` Properties:
  - `icon?: string`, `label?: string`, `tooltip?: string`, `toggled?: boolean`, `onClick?: function`, 
    `onClickAnimation?: boolean`, `asText?: boolean`, `successFeedback?: boolean`
- `domOn(eventName: string, cb: function, { target }?): function` convenient alternative to addEventListener/removeEventListener.
  The default target is window. Returns a callback to remove the listener. 
- `useBatch(worker, job): { data }` this is a bit complicated, please refer to source `shared/react.ts`. 
- `getNotifications(channel: string, cb: (eventName: string, data:any) => void)`
  receive messages when the backend uses `notifyClient` on the same channel.
  The promise resolves on the first connection. Call `subscription.close()` to unsubscribe.
  Use `subscription.addEventListener('open', callback)` to refresh state after each reconnection.
  Remove the listener with `subscription.removeEventListener('open', callback)`.
- `html(html: string): ReactNode` convert html code to React
- `debounceAsync: function` like lodash.debounce, but also avoids async invocations to overlap.
  For details please refer to `src/debounceAsync.ts`.
- `loadScript(uri: string): Promise` load a js file. If uri is relative, it is based on the plugin's public folder.
- `customRestCall(name: string, parameters?: object): Promise<any>` call backend functions exported with `customRest`.
- `userBelongsTo(groupOrUsername: string | string[]): boolean` returns true if the current account is or belongs to the name(s) specified. 
  Frontend counterpart of `api.ctxBelongsTo`.
- `DirEntry: class_constructor(n :string, otherProps?: DirEntry)` this is the class of the objects inside `HFS.state.list`;
  in case you need to add to the list, do it by instantiating this class. E.g. `new HFS.DirEntry(name)`.
  Supply a decoded name. Relative names use the current folder. Names starting with `/` are relative to the origin, so include the mount path if needed, e.g. `new HFS.DirEntry('/hfs/docs/')` for a server mounted at `/hfs`.
- `fileShow(entry: DirEntry, options?: { startPlaying: true ): boolean` open file-show on the specified entry.
  Returns falsy if entry is not supported.
- `copyTextToClipboard(text: string)` self-explanatory.
- `urlParams: object` you'll find each parameter in the URL mapped in this object as string.
- `pathSeparator: string` you'll find \ or / depending on what OS HFS is running on
- `fileShowComponents: { Video, Audio }` exposes standard components used by file-show. Can be useful if you need extend them, inside `fileShow` event.
- `isShowSupported(entry: DirEntry): boolean` true if the entry is supported by Show. 
- `textSortCompare(a: string, b: string): number` the function HFS will use for text sorting. 
  Returns a negative if `a` must go before `b`, a positive if `b` must go before `a`, or zero if they have same order.
  It's exposed for you to use, or to overwrite if you need.
- `elementToEntry(el: HTMLElement): DirEntry | undefined` given a DOM element, returns the DirEntry associated to it, if any.
- `isVideoComponent(Component): boolean` tell if the component is used by show for video files. 
- `markVideoComponent(Component): Component` if you replace the show-video component with yours, wrap it with this function.
- `isAudioComponent(Component): boolean` tell if the component is used by show for audio files.
- `markAudioComponent(Component): Component` if you replace the show-audio component with yours, wrap it with this function.
- `customizeText(changes: { [key]: string }, languageCode?: string)` customize text. Find text keys to change, and assign new text.
    If you don't specify a languageCode, the change will apply to all languages (and has precedence).
    Find they keys in this file https://github.com/rejetto/hfs/blob/main/src/langs/hfs-lang-en.json (english language).

- The following properties are accessible only immediately at top-level; don't call it later in a callback.
- `getPluginConfig()` returns object of all config keys that are declared frontend-accessible by this plugin.
- `getPluginPublic()` returns plugin's public folder, with final slash. Useful to point to public files.

### Frontend API events

API at this level is done with frontend-events, that you can handle by calling

```typescript
HFS.onEvent(eventName: string, callback: (parameters: object, extra: object) => any)
``` 

All events of this type have all parameters in a single object, so it's technically a single parameter.
Its content, and what you can return in your callback, vary with the event name.
Refer to the specific event for further information.
Second parameter is explained in the dedicated section, below.

Some frontend events can return HTML, which can be expressed in several ways:
- as a string containing markup
- as DOM Nodes, using methods like `document.createElement()`
- as a ReactNode or an array of them
- as a Promise for any of the above

So when referring to type `Html`, below, we are actually meaning `Promisable<string | Element | ReactNode | ReactNode[]>`.

These events will receive, in addition event's specific properties, a `def` property
with the *default* content that will be displayed if no callback returns a valid output.
It is useful if you want to embed such default content inside your content.
Most events have this `def` undefined as they have no default content and are designed for custom insertions,
but when this is not the case, you can replace the default content with nothing by returning `null`.
You can produce output for such events also by adding sections (with same name as the event) to file `custom.html`.

#### Extra object

This is an advanced topic, rarely needed.
The "extra" object is the second parameter of your callback, and has the following properties:
- `output: any[]` array of values returned by all plugin/callbacks (so far).
- `setOrder(order: number)` if you need to prioritize your output (and see it before) with respect to other plugins, 
  you can specify a negative number. Use a positive number to get the opposite.
  
#### Execution order

Callbacks configured by all plugins are executed in the order onEvent was called. 
You can require executing your callback after others by appending `:after` to the event name.
E.g. HFS.onEvent("entryIcon:after", ...)

#### List of frontend events

This is a list of available frontend-events, with respective object parameter and output.

- `additionalEntryDetails`
  - use this to add HTML at the beginning of the `entry-details` container.
  - parameter `{ entry: DirEntry }` current entry. `DirEntry` extends `DirEntryBackend` and adds:
    - `name: string` name of the entry.
    - `ext: string` just the extension part of the name, dot excluded and lowercase.
    - `isFolder: boolean` true if it's a folder.
    - `uri: string` absolute uri of the entry.
    - `cantOpen: boolean` true if current user has no permission to open this entry
    - `getNext/getPrevious: ()=>DirEntry` return next/previous DirEntry in list
    - `getNextFiltered/getPreviousFiltered: ()=>DirEntry` as above, but considers the filtered-list instead
    - `getDefaultIcon: ()=>ReactElement` produces the default icon for this entry
  - output `Html`
- `entry`
  - called displaying each entry of the list, and optionally produce HTML code that will completely replace the entry row/slot.
  - parameter `{ entry: DirEntry }` (refer above for DirEntry object)
  - output `Html` 
    - return null if you want to hide this entry, or undefined to leave it unchanged
- `afterEntryName`
  - use this to add HTML after the name of the entry.
  - parameter `{ entry: DirEntry }` (refer above for DirEntry object)
  - output `Html`
- `entryIcon`
  - use this to change the entry icon.
  - parameter `{ entry: DirEntry }` (refer above for DirEntry object)
  - output `Html`
- `beforeHeader` & `afterHeader`
  - use this to add HTML right before/after the `header` part
  - output `Html`
- `beforeLogin`
  - no parameter
  - output `Html`
  - you can generate inputs with a name, and they will be sent to the login API
- `beforeLoginSubmit`
  - no parameter
  - output `Html`
  - you can generate inputs with a name, and they will be sent to the login API
- `loginUsernameField`
  - no parameter
  - output `Html`
- `loginPasswordField`
  - no parameter
  - output `Html`
- `fileMenu`
  - add or manipulate entries of the menu. If you return something, that will be added to the menu.
    You can also delete or replace the content of the `menu` array.
  - parameter `{ entry: DirEntry, menu: FileMenuEntry[], props: FileMenuProp[] }`
  - output `Promisable<undefined | FileMenuEntry | FileMenuEntry[]>`
    ```typescript
    interface FileMenuEntry {
      id?: string, 
      label: ReactNode,
      subLabel: ReactNode,
      href?: string, // use this if you want your entry to be a link
      icon?: string, // supports: emoji, name from a limited set
      onClick?: () => (Promisable<boolean>) // return false to not close menu dialog
      //...rest is transfered to <a> element, for example 'target', or 'title' 
    }
    type FileMenuProp = { id?: string, label: ReactNode, value: ReactNode } | ReactElement
    ```
    Example, if you want to remove the 'show' item of the menu:
    ```typescript
    HFS.onEvent('fileMenu', ({ entry, menu }) => {
    const index = menu.findIndex(x => x.id === 'show')
    if (index >= 0)
      menu.splice(index, 1)
    })
    ```
    or if you like lodash, you can simply `HFS._.remove(menu, { id: 'show' })`
- `fileShow`
  - you receive an entry of the list, and the default Component that will be used.
    You can optionally replace Component in the parameters object, or return it, but replacing is chainable with other plugins.
    Your component will be rendered with the following props:
    - `src`: string, uri of the entry
    - `className`: string, this must be reported in your component
    - `onLoad`
    - `onError`
    - `onPlay`
  - parameter `{ entry: DirEntry, Component: FC }` (refer above for DirEntry object)
  - output `ReactComponent | undefined`
- `showNext`
  - emitted when file-show selects the entry that forward navigation or auto-play will open next.
    It is emitted before the transition, including in shuffle mode; `next` is undefined at the end unless repeat is enabled.
  - parameter `{ current: DirEntry, next?: DirEntry }`
- `showPlay`
  - emitted on each file played inside file-show. Use setCover if you want to customize the background picture.
  - parameter `{ entry: DirEntry, setCover(uri: string), meta: { title, album, artist, year } }`
- `menuZip`
  - parameter `{ def: ReactNode }`
  - output `Html`
- `validatePassword`
  - called when a user chooses a new password, before confirmation and SRP generation (not in Admin)
  - parameter `{ username: string, password: string }`
  - return a string error message, or true to just stop, or nothing/falsy to accept it; the first error is displayed
  - async supported
  - validation runs only in the browser and does not enforce a server-side policy
- `userPanelAfterInfo`
  - no parameter
  - output `Html`
- `uriChanged`
  - DEPRECATED: use `watchState('uri', callback)` instead.
  - parameter `{ uri: string, previous: string }`
- `sortCompare`
  - you can decide the order of entries by comparing two entries.
    Return a negative value if entry `a` must appear before `b`, or positive if you want the opposite.
    Return zero or any falsy value if you want to leave the order to what the user decided in his options.
  - parameter `{ a: DirEntry, b: DirEntry }`
  - output `number | undefined`
- `enableEntrySelection`
  - selection of multiple entries is used for some standard actions like deletion or zip. 
    When none of such standard actions is permitted on an entry, its selection control (checkbox) is disabled.
    If no entry can be selected, checkboxes are hidden and the Select button becomes Filter.
    If you want to override this behavior, because you have a custom action that makes use of the selection, return `true`.
  - parameter `{ entry: DirEntry }`
  - output `boolean`
- `entryToggleSelection`
  - an entry is being un/selected
  - parameter `{ entry: DirEntry }`
  - can be prevented
- `newListEntries`
  - new entries for the list have being fetched from the server
  - parameter `{ entries: DirEntry[] }`
- `loginOk`
  - parameter `{ username }`
- `loginFailed`
  - parameter `{ username, error }`
- All of the following have no parameters and you are supposed to output `Html` that will be displayed in the described place:
  - `appendMenuBar` inside menu-bar, at the end
  - `afterMenuBar` between menu-bar and breadcrumbs
  - `afterBreadcrumbs` between breadcrumbs and folder-stats
  - `afterFolderStats` between folder-stats and filter-bar
  - `afterFilter` at the input of the filter-bar
  - `afterList` at the end of the files list
  - `beforeOptions` at the beginning of the options dialog
  - `afterOptions` at the end of the options dialog
  - `footer` at the bottom of the screen, even after the clipboard-bar (when visible)
  - `unauthorized` displayed behind the login dialog accessing a protected folder
  - `userPanelAfterInfo` visible to logged-in users, after the click on the button with their username, between user-info and buttons

## Backend events

These events happen in the server, and not in the browser.
You can listen to these events accessing `api.events` in the `init` function of the plugin.
E.g.:
```js
exports.init = function(api) {
    const cancelListening = api.events.on('spam', () => 'spam received!')
    // pass the canceller callback to the 'unload', so the subscription will be correctly disposed when the plugin is stopped   
    return { unload: cancelListening }
}
```

But javascript allows a shorter and equivalent syntax for the example above:

```js
exports.init = api => ({
    unload: api.events.on('spam', () => 'spam received!')
})
```

### Async

Only where specified, events support async listeners, like
```js
api.events.on('deleting', async () => your-code-here)
```

### Stop, the way you prevent default behavior

Some events allow you to stop their default behavior, by returning `api.events.stop`.
This is reported in the list below with the word "preventable".

```js
api.events.on('deleting', ({ node }) => {
    if (!node.source.endsWith('.jpg'))
        return api.events.stop
})
```

The example above will return false only when the file is NOT ending with .jpg, thus allowing only jpg files to be deleted.

### Available events

This section is still partially documented, and you may need to have a look at the sources for further details.

- `deleting` called just before trying to delete a file or folder (which still may not exist and fail)
  - parameters: { node, ctx }
  - async supported
  - preventable
- `login`
  - parameters: { ctx }
- `logout` called just before the logout is done
  - parameters: { ctx }
- `attemptingLogin` called when the login process starts and before SRP proof verification
  - parameters: { ctx, username, via? }
    - via?: string
      - `'url'` for `?login=...`, `'header'` for "Basic" authentication (including credentials using the
        @-syntax in the URL), `'api'` for clear-text API login, `'srp'` for the initial SRP request,
        or `'srp2'` for SRP proof verification
  - async supported
  - preventable
- `failedLogin`
  - parameters: { ctx, username, via? }
- `loginAttemptFinished` called when a clear-text login attempt or SRP proof verification finishes, including prevented attempts. It doesn't include plugins calling setLoggedIn and auto_login_net.
  - parameters: { ctx, username, via, success }
    - via: `'srp'` for SRP; otherwise the same value as `attemptingLogin`
- `clearTextLogin` give plugins the chance to authenticate users
  - parameters: { ctx, username, password, via: 'url' | 'header' | 'api' }
  - async supported
  - return: `true` to consider authentication done
- `finalizingLogin`
  - parameters: { ctx, username, inputs, via? }
    - via: `'body'`, `'url'`, `'header'` (password in the specified part of the request), `'srp'` (SRP was used), or `'net'` (`auto_login_net`)
      - identifies the actual login path, not just credentials present in the request
      - may be absent for plugins calling `setLoggedIn` without specifying it
    - username: canonical account name
    - inputs: object
      - merge of all inputs both from body and URL
      - all fields with a `name` attribute in the form, included those added by plugins, are included 
  - async supported
  - preventable (login is denied with a generic message)
  - return: a non-empty string to deny login with that message
- `configReady` when the config is fully loaded (the boolean flags whether we started without an existing config file)
  - parameters: { startedWithoutConfig: boolean }
- `config.KEY` where KEY is the key of a config that has changed
  - parameters: newValue
- `connectionClosed`
  - parameters: connection
- `connection`
  - parameters: connection
- `connectionUpdated`
  - parameters: connection
- connectionNewIp
  - parameters: connection
- `console`
  - parameters: { ts, msg, k: 'log' | 'warn' | 'error' | 'debug' }
- `dynamicDnsError`
  - parameters: { ts, error, url }
- `httpsReady` when the HTTPS server becomes available (no parameters)
- `spam`
  - parameters: { ctx }
- `beforeLog` called after the response completes, before writing an access/error log entry or emitting `log`/`error_log`.
  Requests already excluded by logging settings do not trigger this event. Console output is unaffected.
  - parameters: { ctx }
  - synchronous, preventable: return `api.events.stop` to omit the entry
  - example: exclude all 307 redirects, including those generated by `force_https` before plugin middleware runs:
    ```js
    api.events.on('beforeLog', ({ ctx }) => {
        if (ctx.status === 307) return api.events.stop
    })
    ```
- `log`
  - parameters: { ctx, length, user, ts, uri, extra }
- `error_log`
  - parameters: { ctx, length, user, ts, uri, extra }
- `logRotated` called as soon as the zipping is done and just before the original is deleted.
  If you need to work on the original, please be async (return promise) so that HFS knows when you are done and will delay deletion accordingly. 
  - parameters: { path, zipPath }
  - async supported
- `accountReferences` (HFS 3.5): running plugins can participate in account deletion from Admin.
  - parameters: `{ usernames: string[], cleanup: boolean }` with normalized account names
  - With `cleanup: false`, return a short label describing matching references, or nothing if there are none. Leave the references intact.
  - With `cleanup: true`, remove references to the accounts in `usernames`. HFS sends this only when the administrator requests cleanup and only for accounts successfully deleted. Async handlers are supported.
- `accountRenamed`
  - parameters: { from, to } 
- `pluginDownload`
- `pluginUpdated`
- `pluginInstalled`
  - parameters: plugin
- `pluginUninstalled`
- `pluginStopped`
- `pluginStarted`
- `listening`
  - parameters: { server, port }
- `httpsServerOptions` if you need to customize the options of the https server.
  - return: object with some properties [documented here](https://nodejs.org/api/https.html#httpscreateserveroptions-requestlistener).  
- `uploadStart`
  - parameters: { ctx, fullPath, tempName, resume, fullSize, writeStream } 
  - preventable
  - return: callback to call when upload is finished
- `uploadFinished`
  - parameters: { ctx, uri, fullPath, writeStream }
  - if you change the file, you are responsible to update `uri` and `fullPath` of the object parameter.
- `publicIpsChanged`
  - parameters: { IPs, IP4, IP6, IPX }
- `newSocket`
  - parameters: { socket, ip }
  - preventable
  - return: you can return a string with a message that will be logged, and it will also cause disconnection
- `getList` called when get=list on legit requests to ?get=list
    - parameters: { node, ctx }
    - async supported
    - stoppable
- `dirEntry` called for each entry before it is sent to the frontend list
  - parameters: { entry, listUri, ctx, node }
    - `entry: DirEntryBackend`
    - `listUri: string`
    - `ctx: Context`
    - `node: VfsNode`
  - async supported
  - preventable (the entry will be skipped)
  - note: legacy `onDirEntry` hooks run first; use this event for new code
  - types `DirEntryBackend` fields:
    - `n: string` name of the entry. (May include the relative path when searching in subfolders.)
    - `s?: number` size of the entry, in bytes. It may be missing, for example, for folders.
    - `m?: Date` modified-time.
    - `c?: Date` creation-time.
    - `p?: string` permissions.
    - `comment?: string` comment for the entry.
    - `web?: boolean` true for web links.
    - `url?: string` target url for links.
    - `target?: string` target for links.
    - `icon?: string | true` icon override or true for "specific for this file".
    - `order?: number` custom sort order.  
- `listDiskFolder` called when a list is read from the disk; useful to implement a cache
  - parameters: { path, ctx?, hidden }
  - async supported 
  - return: to prevent the default listing and provide such a list yourself, return an array or iterator;
    to let the default behavior while getting the content of the list, return a function, and it will be called for each
    entry, passed as first parameter (an object of standard class fs.Dirent), and when the list is over it will be called
    with a boolean, true if the list is completed and false if it was aborted
- `checkVfsPermission` called when a vfs permission is checked
  - parameters: { node, perm, who, ctx }
    - `perm: string` is the permission we are checking for
    - `node: VfsNode` is the node on which the permission is checked
    - `who: Who` is like `node[perm]`, that is the configured permission on the node, 
      but without references to other permissions or the object form, as they have already been translated
  - return: an http error as number >= 400, or 0 or undefined
- `request` called for every incoming HTTP request, as an alternative to plugin `middleware` callbacks
  - parameters: { ctx }
  - async supported
  - preventable
  - return: callback(s) to run after request handling is completed, similar to `middleware` upstream
- `alert` called when HFS receives important announcements or security notices about your version (from the repo on GitHub)
  - parameters: { message: string }

# Notifications (backend-to-frontend events)

You can send messages from the backend (plugin.js) using `api.notifyClient`, and receive on the frontend
using `HFS.getNotifications`. Find details in the reference above.

Example:

`plugin.js`
```js
exports.init = api => {
    const t = setInterval(() => api.notifyClient('test', 'message', 'hello'), 5000)
    return {
        frontend_js: 'main.js',
        unload() {
            clearInterval(t)
        }
    }
}
```
`public/main.js`
```js
HFS.getNotifications('test', console.log)
```

# The `ctx` object

HFS is currently based on [Koa](https://koajs.com), so you'll see some things related to it in the backend API.
The most prominent is the `ctx` object, short for "context".
To know what the Context object offers, please refer to [Koa documentation](https://github.com/koajs/koa/blob/master/docs/api/context.md).
Additional methods you may be interested in:
- `ctx.disconnect(logMessage?: string)`
- `ctx.stop()` (explained in the *middleware* section)
- `ctx.isAborted(): boolean` if the client will actually never receive the response

HFS adds a few useful properties in the `ctx.state` object. Some of it may turn out to be useful,
so we prepared this list as a quick reference, but beware that it may become out of date and needs a double check.
If so, please report, and we'll do our best to update it asap.
Where there is too little information, you'll have to consult the source code. Apologies.

    originalPath: string // before roots is applied
    root?: string // root path applied to this request
    browsing?: string // for admin/monitoring
    dontLog?: boolean // don't log this request
    logExtra?: object
    completed?: Promise<unknown>
    spam?: boolean // this request was marked as spam
    params: Record<string, any>
    account?: Account // user logged in
    usernames?: Set<string> // cached expanded usernames for permission checks
    revProxyPath: string
    connection: Connection
    whenProxyDetected?: Date
    skipFilters?: boolean
    vfsNode?: VfsNode
    includesLastByte?: boolean
    considerAsGui?: boolean // treat this request as part of the gui
    serveApp?: boolean // please, serve the frontend app
    uploadPath?: string // current one
    uploads?: string[] // in case of request with potentially multiple uploads (POST), we register all filenames (no full path)
    length?: number
    opProgress?: number // current transfer progress, from 0 to 1
    opTotal?: number // total bytes for the current operation
    opOffset?: number // initial completed fraction for resumed operations
    originalStream?: typeof ctx.body
    uploadDestinationPath?: string // this value is the temporary file in uploadStart and the final one in uploadFinished
    uploadSize?: number // final upload size
    archive?: string
    fileSource?: string // set when serving a file
    fileStats?: Stat // file attributes
    webdavDetected?: boolean // there's no clear way to detect a webdav client, but this is the result of the heuristic in HFS
    getOrHead: boolean // method is GET or HEAD

## Other files

Together with the main file (plugin.js), you can have other files, both for data and javascript to include with `require('./other-file')`.
Notice that in this case you don't use `api.require` but classic `require` because it's in your plugin folder.

HFS automatically reloads enabled plugins when server files (`.js`, `.cjs`, `.mjs`, `.json`, or `.node`) change,
including files in subfolders. Changes under `public` and `storage` do not restart the plugin.

These files have a special meaning:

- `public` folder, and its files will be accessible at `/~/plugins/PLUGIN_NAME/FILENAME`
- `custom.html` file, that works exactly like the main `custom.html`. Even when same section is specified
  by 2 (or more) files, both contents are appended.

## Node modules

You can run `npm install` inside your plugin's folder. This creates a `node_modules` directory that will be included as part of your plugin package.

## Storage

Plugins that need to store generated data persistently should put all the files in the "storage" folder that is
automatically created for each plugin. In your plugin you can get this path by reading `api.storageDir`.
Failing to do so may cause your plugin to lose data during automatic updates.

There is a very powerful way to store data, that is by using `api.openDb`. This will automatically create the file
inside the storage folder. For further details please refer to the dedicated documentation.

## Dependencies

You run vanilla javascript here, in the backend and/or in the browser, so the tools you have for dependencies
are the ones provided by node.js and/or the browser.
If you use a library for the browser, you'll have to keep it in the "public" folder, as the browser must be able to load it.
If you want to use a module for node.js, just include "node_modules" folder (not in "public" folder).
You can decide if you want to use some building system/transpiler, but you'll have to set it up yourself.

## Publish your plugin

While you may just put a zip on any website, that would require manual installation.
If you want to appear in the Admin-panel, for easier finding and installation, please do as follows.

Be sure that you are exporting (not returning) the essential properties, like `apiRequired` or `versionRequired`.
Find the full list in the [Things a plugin can export](#things-a-plugin-can-export) section, tagged *[STATIC JSON]*.

Suggested method for publishing is to have a dedicated repository on GitHub, with topic `hfs-plugin`.
To set the topic go on the repo home and click on the gear icon near the "About" box.
Be sure to also fill the "exports.description" field, especially with words that people may search for.

The Admin plugin catalog in HFS is cached locally across restarts. Opening or searching it checks GitHub again
when the last successful refresh is at least 5 minutes old. A cached catalog less than 24 hours old stays
visible during the refresh; older catalogs are not displayed. Searches match the repository name/owner,
repository description, and plugin description. Metadata is downloaded again only when the repository's
push date or default branch changes, or HFS is upgraded. Installed-plugin update checks remain independent
of this catalog cache.

If the name of the repository has the prefix "hfs-", or a suffix "-plugin", it won't be displayed. Eg: "hfs-chat" will be displayed as "chat".
This is good way to have a clearer repository name on github, while avoiding being redundant within the context of the HFS' UI. 

The files intended to be installed must go in a folder named `dist`.
You can keep other files outside.

If you have platform-dependent files, you can put those files in `dist-PLATFORM` or `dist-PLATFORM-ARCHITECTURE`.
For example, if you want some files to be installed only on Windows with Intel CPUs, put them in `dist-win32-x64`.

Possible values for platform are `aix`, `darwin`, `freebsd`, `linux`, `openbsd`, `sunos`, `win32`.

Possible values for CPUs are `arm`, `arm64`, `ia32`, `mips`, `mipsel`, `ppc`, `ppc64`, `s390`, `s390x`, `x64`.

You can refer to these published plugins for reference, like
- https://github.com/rejetto/simple-player/
- https://github.com/rejetto/theme-example/

Published plugins must have `exports.apiRequired` or `exports.versionRequired`.

### Multiple versions

It is possible to publish different versions of the plugin to be compatible with different versions of HFS.
To do that, just have your other versions in branches with name starting with `api`.
HFS will scan through them in inverted alphabetical order searching for a compatible one.

## React developers

Using React is a good option to create a frontend parts for your plugin.
Most React developers are used to JSX, which is not (currently) supported here.
If you want, you can try solutions to support JSX, like transpiling.
Anyway, React is not JSX, and can be easily used without.

Any time in JSX you do
```jsx
<button onClick={() => console.log('hi')}>Say hi</button>
```

This is just translated to
```js
h('button', { onClick: () => console.log('hi') }, 'Say hi')
```

Where `h` is just `import { createElement as h } from 'react'`.

## Internationalization (i18n)

To make your plugin multi-language you can use `t` function in javascript, like this: `t('myPlugin_greeting', "Hello!")`.

In frontend you get `t` from `HFS`, like this `const { t } = HFS`, while in backend you need to do 
`const { t } = await api.i18n(ctx)` inside an `async init` ([see example](https://github.com/rejetto/download-quota/blob/main/dist/plugin.js)).
When possible, we suggest to do translation in the frontend. 

Now that your code is ready, to translate in some language you'll add files like `hfs-lang-XX.json` to your plugin (same folder as plugin.js),
where XX is the language code. Development builds load these dictionaries in both the frontend and Admin,
including translations for plugin option labels and helper text. Supply `hfs-lang-en.json` as well to map
English option text to your translation keys. The system is basically the same used to translate the rest of HFS,
and you can [read details here](https://github.com/rejetto/hfs/wiki/Translation).

In the previous example `myPlugin_greeting` is the name of the translation, while `Hello!` is the default text.
Instead of `myPlugin` use some text that you feel unique and no one else will use, to be sure that the same name
is not used by another plugin, or even HFS in the future. We suggest to use your plugin's name in camelCase. 

If you need to pass variables in the text, introduce a third parameter in the middle.
Eg: `HFS.t('myPlugin_filter_count', {n:filteredVariable}, "{n} filtered")`

### Language customization

One can change a specific text by overriding existing translation. Example: you want to change the text for "Options" to "Settings".
If you want to override for a specific language, for example english with language-code `en`:

```js
HFS._.set(HFS.lang, 'en.translate.Options', 'Settings')
```

This works because all translations are stored inside `HFS.lang`.
Using `HFS._.set` is not necessary, but in this case is convenient, because the language-code key may not exist.

If you want to override a text regardless of the language, use the special language-code `all`. 

## DNS certificate providers

HFS owns ACME orders, validation, certificate installation and renewal. A plugin can add a DNS provider:

```js
exports.apiRequired = 13.6
exports.init = api => {
    api.registerAcmeDnsProvider('My DNS', {
        // increment only when saved credentials/configuration become incompatible
        config_version: 1,
        fields: { token: { label: "API token", secret: true } },
        async present({ name, zone, relative, value }, credentials) {
            const id = await createTxt(zone, name, value, credentials.token)
            return async function cleanup() {
                await deleteTxt(zone, id, credentials.token)
            }
        }
    })
}
```

`createTxt` and `deleteTxt` above stand for your provider's HTTP implementation. `name` is the full validation name after any CNAME delegation, `zone` comes from SOA discovery, and `relative` is the name relative to that zone. `label` is optional and falls back to the registered ID. Every field is required when issuing a certificate; `secret` selects a password input. Optional `help_url` links to instructions for obtaining credentials. Optional `propagation_timeout` sets the DNS polling limit in seconds (default 300).

`present` must preserve existing TXT values and return a cleanup function that removes only its own record/value. It may be called concurrently for the base domain and wildcard, even on the same DNS name. APIs which replace whole record sets must serialize read/modify/write operations. A provider supporting only one TXT value at a time is not compatible with this interface's concurrent challenges.

Registration returns an unregister function and is also removed automatically when the plugin unloads or initialization fails. IDs must be unique. An in-flight operation retains the provider callbacks it started with; do not invalidate resources required by its cleanup on unload. Failures must not include credentials in messages. Unavailable providers fail renewal visibly; HFS never silently selects another provider.

## API version history

- 2
  - config.type:array
- 3 (v0.21.0)
  - config.defaultValue
  - async for init/unload
  - api.log
- 4 (v0.23.0)
  - config.type:real_path
  - api.subscribeConfig
  - api.setConfig
  - api.getHfsConfig
- 4.1 (v0.23.4)
  - config.type:array added $width, $column and fixed height
- 5 (v0.33.0)
  - frontend event: afterEntryName
- 6 (v0.38.0)
  - config.frontend
- 7 (v0.42.0)
  - frontend event: fileMenu
  - HFS.SPECIAL_URI, PLUGINS_PUB_URI, FRONTEND_URI,
- 8 (v0.43.0)
  - entry.name & .uri
  - tools.dialogLib
  - HFS.getPluginConfig()
- 8.1 (v0.45.0) should have been 0.44.0 but forgot to update number
  - full URL support for frontend_js and frontend_css
  - custom.html
  - entry.cantOpen, ext, isFolder
  - HFS.apiCall, reloadList, logout, h, React, state, t, _, dialogLib, Icon, getPluginPublic
  - second parameter of onEvent is now deprecated
  - renamed: additionalEntryProps > additionalEntryDetails & entry-props > entry-details
  - frontend event: entryIcon
- 8.23 (v0.46.0)
  - entry.getNext, getPrevious, getNextFiltered, getPreviousFiltered, getDefaultIcon
  - platform-dependent distribution
  - HFS.watchState, emit, useApi
  - api.storageDir, customApiCall
  - exports.depend
  - frontend event: fileShow
- 8.3 (v0.47.0)
  - HFS.useBatch
  - FileMenuEntry.id, .subLabel
- 8.4 (v0.48.2)
  - HFS.fileShow
  - api.Const (api.const is now deprecated)
- 8.5 (v0.49.0)
  - frontend event: entry
  - exports.onDirEntry: entry.icon
  - customApiCall supports any number of parameters
- 8.65 (v0.51.0)
  - plugin's own hfs-lang files
  - HFS.state.props.can_overwrite
  - ctx.state.considerAsGui
  - frontend event: userPanelAfterInfo
  - breaking: moved custom properties from ctx to ctx.state
  - HFS.navigate
  - internationalization
- 8.72 (v0.52.0)
  - HFS.toast
  - HFS.misc functions
  - HFS.state.uri
  - ~~frontend event: uriChanged~~
- 8.891 (v0.53.0)
  - api.openDb
  - frontend event: menuZip
  - config.type:username
  - api.events class has changed
  - backend event: deleting
  - frontend event "fileMenu": changed props format
  - api.getConfig() without parameters
  - api.notifyClient + HFS.getNotifications
  - HFS.html
  - HFS.useSnapState
  - HFS.debounceAsync
  - HFS.loadScript
  - HFS.iconBtn
  - middleware: ctx.stop()
    - the old way of returning true is now deprecated
  - exports.customHtml
  - more functions in HFS.misc
  - frontend event 'entry' can now ask to skip an entry
  - backend events: login attemptingLogin failedLogin
- 9.6 (v0.54.0)
  - frontend event: showPlay
  - api.addBlock
  - api.misc
  - api.events.stop
  - frontend event: paste
  - exports.customRest + HFS.customRestCall
  - config.type: vfs_path
  - frontend event: sortCompare
  - HFS.userBelongsTo
  - HFS.DirEntry
  - frontend event: appendMenuBar
  - config.helperText: basic md formatting
  - HFS.onEvent.setOrder
  - backend event: newSocket
- 10.3 (v0.55.0)
  - HFS.copyTextToClipboard
  - HFS.urlParams
  - exports.beforePlugin + afterPlugin
  - config.type: color
  - config.showIf
  - init can now return directly the unload function
  - api.i18n
  - frontend event: newListEntries
  - HFS.fileShowComponents
  - api.ctxBelongsTo
  - api.getCurrentUsername
- 11.6 (v0.56.0)
  - api.setError 
  - frontend events: afterBreadcrumbs, afterFolderStats, afterFilter
  - config.type.vfs_path: folders, files
  - api.subscribeConfig supports multiple keys
  - api.getAccount, addAccount, delAccount, updateAccount, renameAccount, getUsernames
  - automatic unload of api.subscribeConfig
  - api._
  - config.type=showHtml
- 12.3 (v0.57.0)
  - backend event: finalizingLogin, httpsServerOptions, clearTextLogin, listDiskFolder
  - frontend events: beforeLoginSubmit, loginUsernameField, loginPasswordField
  - exports.changelog
  - automatic unload of api.events listeners
  - removed DirEntry.t
  - api.setInterval, setTimeout
  - HFS.Btn
  - HFS.watchState added third parameter
  - frontend events: async for fileMenu and html-producers
  - config.type: date_time, net_mask
  - config.getError
- 12.5 (v0.57.2)
  - changed parameters for events log, error_log, failedLogin, accountRenamed
  - HFS.fileShow return value
  - HFS.isShowSupported
- 12.6 (v0.57.6)
  - HFS.textSortCompare
- 12.8 (v0.57.10)
  - api.onServer
  - HFS.elementToEntry
  - backend event: checkVfsPermission
- 12.9 (v0.57.14)
  - frontend event fileShow gets Component parameter 
- 12.91 (v0.57.15)
  - HFS.isVideoComponent, HFS.markVideoComponent, HFS.isAudioComponent, HFS.markAudioComponent 
- 12.92 (v0.57.16)
  - fixed checkVfsPermission
- 12.93 (v0.57.17)
  - uploadStart now gets fullPath, tempName, resume, fullSize
  - ctx.disconnect(logMessage)
- 12.94 (v0.57.24)
  - HFS.onEvent now supports :after
  - HFS.userBelongsTo now supports array of usernames
- 12.96 (v0.57.27)
  - frontend events: loginOk, loginFailed
  - api.normalizeFilename
- 12.97 (v0.57.28)
  - HFS.customizeText 
- 13 (v3.1.0)
  - backend events: dirEntry, request, alert
  - HFS.pathSeparator
  - config.type=show_html
- 13.1 (v3.2.0)
  - backend events: logRotated
  - listDiskFolder gets "hidden" parameter
  - backend event uploadFinished: fullPath corresponds to the path that was actually written
- 13.4 (v3.3.1)
  - exports.disableDefaultStyle
  - frontend event: validatePassword
  - `api.onServer` callbacks can return a cleanup function
  - `finalizingLogin`: canonical username and login veto with an optional error message
- 13.5 (v3.3.2)
  - `finalizingLogin`: `via` identifies the login origin
- 13.6 (v3.4.0)
  - backend event: beforeLog
  - `api.registerAcmeDnsProvider`
- 13.72 (v3.4.0)
  - backend event: loginAttemptFinished
  - frontend events: beforeOptions, afterOptions
  - config.type: password
  - exports.versionRequired
- 13.73 (v3.4.2)
  - attemptingLogin: `via` now can be `srp2`
- 14 (v3.5.0)
  - `admin_js`, `admin_css` and Admin GUI API
  - Admin login events: `beforeLogin`, `beforeLoginSubmit`
  - `HFS.admin.addPage`, `HFS.admin.addPluginsTab`, `HFS.admin.addLogsTab`
  - `api.registerPublicRoute`
  - `api.registerSearch`
  - frontend events: `searchFields`, `showNext`
  - `HFS.createSha512`
  - `api.onDirectoryCache`
  - `beforePlugin` and `afterPlugin` support repo
